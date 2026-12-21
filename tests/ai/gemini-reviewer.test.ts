import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiReviewError,
  assertValidTreeOid,
  extractBoundedDiff,
  extractConflictPairDiff,
  parseUnifiedDiffHunks,
  redactSecret,
  reviewConflictPairWithGemini,
  reviewDiffWithGemini,
  verifyFindings,
  type RawGeminiReviewResponse,
} from '../../src/ai/index.js';
import { GitRunner } from '../../src/core/git-runner.js';
import { GitFixture } from '../helpers/git-fixture.js';

function createGeminiJsonResponse(payload: RawGeminiReviewResponse, status = 200): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ text: JSON.stringify(payload) }],
          },
        },
      ],
    }),
    {
      status,
      headers: { 'content-type': 'application/json' },
    }
  );
}

const fixtures: GitFixture[] = [];

function makeFixture(): { fixture: GitFixture; runner: GitRunner } {
  const fixture = new GitFixture();
  fixtures.push(fixture);
  return { fixture, runner: new GitRunner(fixture.dir) };
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.dispose();
  }
  vi.restoreAllMocks();
});

describe('extractBoundedDiff', () => {
  it('extracts a real unified diff with file metadata and accurate hunk ranges', async () => {
    const { fixture, runner } = makeFixture();
    const lines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
    fixture.commitFile('src/math.ts', `${lines.join('\n')}\n`, 'init math');
    fixture.commitFile('src/old.ts', 'export const old = 1;\nexport const old2 = 2;\n', 'init old');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/update');
    fixture.checkout('feat/update');
    const updated = [...lines];
    updated[9] = 'export const line10 = 1000; // changed';
    fixture.commitFile('src/math.ts', `${updated.join('\n')}\n`, 'update line 10');
    fixture.commitFile('src/new.ts', 'export const added = true;\n', 'add new');
    fixture.deleteFile('src/old.ts', 'delete old');
    const prTree = fixture.getTreeOid('HEAD');

    const diff = await extractBoundedDiff(runner, baseTree, prTree);

    expect(diff.truncated).toBe(false);
    expect(diff.totalBytes).toBeGreaterThan(0);
    expect(diff.totalBytes).toBe(Buffer.byteLength(diff.diff, 'utf8'));
    expect(diff.files.map((f) => ({ path: f.path, status: f.status, included: f.includedInDiff }))).toEqual([
      { path: 'src/math.ts', status: 'M', included: true },
      { path: 'src/new.ts', status: 'A', included: true },
      { path: 'src/old.ts', status: 'D', included: true },
    ]);

    expect(diff.hunksByFile['src/math.ts']).toHaveLength(1);
    expect(diff.hunksByFile['src/math.ts'][0].newRange).toEqual({ start: 7, end: 13 });
    expect(diff.hunksByFile['src/new.ts'][0].newRange).toEqual({ start: 1, end: 1 });
    expect(diff.hunksByFile['src/old.ts'][0].newRange).toBeNull();
    expect(diff.hunksByFile['src/old.ts'][0].oldRange).toEqual({ start: 1, end: 2 });
  });

  it('enforces maxDiffBytes cap while preserving full file list metadata and UTF-8 safety', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile('src/a.ts', 'const a = "base";\n', 'init a');
    fixture.commitFile('src/b.ts', 'const b = "base";\n', 'init b');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/big');
    fixture.checkout('feat/big');
    const bigContent = Array.from({ length: 80 }, (_, i) => `export const item${i} = "café-${i}-🚀";`).join('\n');
    fixture.commitFile('src/a.ts', `${bigContent}\n`, 'expand a');
    fixture.commitFile('src/b.ts', `${bigContent}\n`, 'expand b');
    const prTree = fixture.getTreeOid('HEAD');

    const maxDiffBytes = 400;
    const diff = await extractBoundedDiff(runner, baseTree, prTree, { maxDiffBytes });

    expect(diff.truncated).toBe(true);
    expect(diff.totalBytes).toBeLessThanOrEqual(maxDiffBytes);
    expect(Buffer.byteLength(diff.diff, 'utf8')).toBeLessThanOrEqual(maxDiffBytes);
    expect(diff.diff.includes('\uFFFD')).toBe(false);
    // Full metadata still lists both changed files
    expect(diff.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    // src/a.ts hunk was truncated before all 80 lines were emitted
    const aHunk = diff.hunksByFile['src/a.ts']?.[0];
    expect(aHunk?.truncated).toBe(true);
    expect(aHunk?.newRange?.end ?? 0).toBeLessThan(80);
  });

  it('enforces maxDiffLines and maxFiles caps', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile('src/base.txt', 'base\n', 'init');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/many');
    fixture.checkout('feat/many');
    fixture.commitFile('src/f1.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', 'f1');
    fixture.commitFile('src/f2.txt', 'a\nb\nc\nd\ne\n', 'f2');
    fixture.commitFile('src/f3.txt', 'x\ny\nz\n', 'f3');
    const prTree = fixture.getTreeOid('HEAD');

    const byLines = await extractBoundedDiff(runner, baseTree, prTree, { maxDiffLines: 8 });
    expect(byLines.truncated).toBe(true);
    expect(byLines.totalLines).toBe(8);

    const byFiles = await extractBoundedDiff(runner, baseTree, prTree, { maxFiles: 2 });
    expect(byFiles.truncated).toBe(true);
    expect(byFiles.files).toHaveLength(3);
    expect(byFiles.files[2].skippedReason).toBe('max_files');
    expect(byFiles.includedFiles).toEqual(['src/f1.txt', 'src/f2.txt']);
  });

  it('skips oversized blobs before invoking git diff-tree -p', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile('src/small.ts', 'export const ok = 1;\n', 'init small');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/blob');
    fixture.checkout('feat/blob');
    fixture.commitFile('src/huge.bundle.js', 'x'.repeat(4000), 'add huge blob');
    fixture.commitFile('src/small.ts', 'export const ok = 2;\n', 'modify small');
    const prTree = fixture.getTreeOid('HEAD');

    const execSpy = vi.spyOn(runner, 'exec');
    const diff = await extractBoundedDiff(runner, baseTree, prTree, { maxBlobBytes: 1024 });

    expect(diff.truncated).toBe(true);
    const hugeMeta = diff.files.find((f) => f.path === 'src/huge.bundle.js');
    expect(hugeMeta?.includedInDiff).toBe(false);
    expect(hugeMeta?.skippedReason).toBe('blob_too_large');
    expect(diff.includedFiles).toEqual(['src/small.ts']);

    const patchCall = execSpy.mock.calls.find((call) => call[0].includes('-p'));
    expect(patchCall).toBeDefined();
    expect(patchCall?.[0]).not.toContain('src/huge.bundle.js');
  });

  it('returns an empty result for identical tree OIDs and rejects invalid OIDs', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile('README.md', 'hello\n', 'init');
    const tree = fixture.getTreeOid('HEAD');

    const empty = await extractBoundedDiff(runner, tree, tree);
    expect(empty.files).toEqual([]);
    expect(empty.diff).toBe('');
    expect(empty.truncated).toBe(false);

    expect(() => assertValidTreeOid('--output=/tmp/x', 'baseTreeOid')).toThrow();
    expect(() => assertValidTreeOid('HEAD~1', 'baseTreeOid')).toThrow();
    expect(() => assertValidTreeOid('deadbeef', 'targetTreeOid')).toThrow();
    await expect(extractBoundedDiff(runner, 'not-a-valid-oid', tree)).rejects.toThrow();
  });

  it('handles binary diffs cleanly', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile('README.md', 'hello\n', 'init');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/bin');
    fixture.checkout('feat/bin');
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.writeFileSync(path.join(fixture.dir, 'asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    fixture.git(['add', 'asset.bin']);
    fixture.git(['commit', '-m', 'add binary']);
    const prTree = fixture.getTreeOid('HEAD');

    const diff = await extractBoundedDiff(runner, baseTree, prTree);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0].isBinary).toBe(true);
    expect(diff.files[0].includedInDiff).toBe(true);
    expect(diff.hunksByFile['asset.bin']).toBeUndefined();
  });

  it('preserves real a/ and b/ top-level directories and literal bracket paths', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile('README.md', 'hello\n', 'init');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/special-paths');
    fixture.checkout('feat/special-paths');
    fixture.commitFile('a/foo.ts', 'export const a = 1;\n', 'add a/foo');
    fixture.commitFile('b/foo.ts', 'export const b = 2;\n', 'add b/foo');
    fixture.commitFile('src/[id].ts', 'export const id = 3;\n', 'add bracket path');
    fixture.commitFile('docs/my guide.ts', 'export const guide = 4;\n', 'add spaced path');
    const prTree = fixture.getTreeOid('HEAD');

    const diff = await extractBoundedDiff(runner, baseTree, prTree);
    expect(diff.includedFiles).toEqual(['a/foo.ts', 'b/foo.ts', 'docs/my guide.ts', 'src/[id].ts']);
    expect(diff.hunksByFile['a/foo.ts']?.[0].newRange).toEqual({ start: 1, end: 1 });
    expect(diff.hunksByFile['b/foo.ts']?.[0].newRange).toEqual({ start: 1, end: 1 });
    expect(diff.hunksByFile['docs/my guide.ts']?.[0].newRange).toEqual({ start: 1, end: 1 });
    expect(diff.hunksByFile['src/[id].ts']?.[0].newRange).toEqual({ start: 1, end: 1 });

    const verified = verifyFindings(
      [
        { file: 'a/foo.ts', severity: 'info', line: 1, title: 'a', detail: 'ok' },
        { file: 'b/foo.ts', severity: 'info', line: 1, title: 'b', detail: 'ok' },
        { file: 'docs/my guide.ts', severity: 'info', line: 1, title: 'space', detail: 'ok' },
        { file: 'foo.ts', severity: 'warning', line: 1, title: 'wrong', detail: 'not in diff' },
      ],
      diff
    );
    expect(verified.map((f) => f.verified)).toEqual([true, true, true, false]);
  });
});

describe('reviewDiffWithGemini & verifyFindings', () => {
  const apiKey = 'AIzaSyTEST-SECRET-KEY+123/456';

  async function buildSampleDiff() {
    const { fixture, runner } = makeFixture();
    const lines = Array.from({ length: 30 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
    fixture.commitFile('src/service.ts', `${lines.join('\n')}\n`, 'init service');
    fixture.commitFile('src/removed.ts', 'export const gone1 = 1;\nexport const gone2 = 2;\n', 'init removed');
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('feat/change');
    fixture.checkout('feat/change');
    const updated = [...lines];
    updated[11] = 'export const v12 = dangerousEval();';
    fixture.commitFile('src/service.ts', `${updated.join('\n')}\n`, 'change line 12');
    fixture.deleteFile('src/removed.ts', 'remove obsolete');
    const prTree = fixture.getTreeOid('HEAD');

    const diff = await extractBoundedDiff(runner, baseTree, prTree);
    return { diff, baseTree, prTree };
  }

  it('sends structured schema request with x-goog-api-key header and verifies findings', async () => {
    const { diff } = await buildSampleDiff();
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return createGeminiJsonResponse({
        summary: 'Updates v12 in src/service.ts and removes src/removed.ts.',
        findings: [
          {
            file: 'src/service.ts',
            severity: 'critical',
            line: 12,
            title: 'Unsafe eval usage',
            detail: 'Line 12 calls dangerousEval(), which introduces an injection risk.',
          },
          {
            file: 'b/src/removed.ts',
            severity: 'info',
            line: 2,
            title: 'File deleted',
            detail: 'Check that no callers still import gone2.',
          },
          {
            file: './src/service.ts',
            severity: 'warning',
            title: 'File-level note',
            detail: 'Consider adding unit tests for this module.',
          },
          {
            file: 'src/hallucinated.ts',
            severity: 'warning',
            line: 1,
            title: 'Non-existent file',
            detail: 'Should be flagged unverified.',
          },
          {
            file: 'src/service.ts',
            severity: 'warning',
            line: 29,
            title: 'Out-of-hunk line',
            detail: 'Line 29 is outside hunk 9..15.',
          },
        ],
      });
    });

    const result = await reviewDiffWithGemini(diff, {
      apiKey,
      fetch: mockFetch as unknown as typeof globalThis.fetch,
      prNumber: 42,
      prTitle: 'Update v12',
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(capturedUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
    );
    expect(capturedUrl).not.toContain(apiKey);
    expect(capturedUrl).not.toContain('key=');
    expect(capturedHeaders['x-goog-api-key']).toBe(apiKey);

    const genConfig = capturedBody.generationConfig as Record<string, unknown>;
    expect(genConfig.responseMimeType).toBe('application/json');
    expect(genConfig.responseSchema).toBeDefined();

    expect(result.model).toBe('gemini-2.5-flash');
    expect(result.summary).toBe('Updates v12 in src/service.ts and removes src/removed.ts.');
    expect(result.verifiedCount).toBe(3);
    expect(result.unverifiedCount).toBe(2);

    expect(result.findings[0].verified).toBe(true);
    expect(result.findings[1].verified).toBe(true);
    expect(result.findings[2].verified).toBe(true);
    expect(result.findings[3].verified).toBe(false);
    expect(result.findings[3].verificationNote).toContain('not present in the extracted diff');
    expect(result.findings[4].verified).toBe(false);
    expect(result.findings[4].verificationNote).toContain('Line 29 is outside changed hunk ranges');
  });

  it('flags findings on lines past a truncated hunk boundary', () => {
    const truncatedPatch = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,20 +1,20 @@',
      '+const l1 = 1;',
      '+const l2 = 2;',
      '+const l3 = 3;',
    ].join('\n');

    const hunks = parseUnifiedDiffHunks(truncatedPatch);
    expect(hunks['src/app.ts'][0].truncated).toBe(true);
    expect(hunks['src/app.ts'][0].newRange).toEqual({ start: 1, end: 3 });

    const verified = verifyFindings(
      [
        { file: 'src/app.ts', severity: 'info', line: 2, title: 'Seen', detail: 'Inside emitted lines' },
        { file: 'src/app.ts', severity: 'warning', line: 15, title: 'Unseen', detail: 'Beyond cap' },
      ],
      {
        baseTreeOid: 'a'.repeat(40),
        targetTreeOid: 'b'.repeat(40),
        files: [
          {
            path: 'src/app.ts',
            status: 'M',
            oldMode: '100644',
            newMode: '100644',
            oldOid: 'a'.repeat(40),
            newOid: 'b'.repeat(40),
            isBinary: false,
            includedInDiff: true,
          },
        ],
        includedFiles: ['src/app.ts'],
        diff: truncatedPatch,
        totalBytes: Buffer.byteLength(truncatedPatch, 'utf8'),
        totalLines: 7,
        truncated: true,
        hunksByFile: hunks,
      }
    );

    expect(verified[0].verified).toBe(true);
    expect(verified[1].verified).toBe(false);
    expect(verified[1].verificationNote).toContain('truncated');
  });

  it('redacts the API key from HTTP errors, network errors, and helper output', async () => {
    const { diff } = await buildSampleDiff();
    const encodedKey = encodeURIComponent(apiKey);

    expect(
      redactSecret(`Failed for ${apiKey} and ${encodedKey} at https://x?key=secret123`, apiKey)
    ).toBe('Failed for [REDACTED] and [REDACTED] at https://x?key=[REDACTED]');

    const httpErrorFetch = vi.fn(async () =>
      new Response(
        `Invalid API key ${apiKey} (encoded: ${encodedKey}) on https://example.com?key=other-key`,
        { status: 401 }
      )
    );

    let caughtHttp: unknown;
    try {
      await reviewDiffWithGemini(diff, {
        apiKey,
        fetch: httpErrorFetch as unknown as typeof globalThis.fetch,
      });
    } catch (err) {
      caughtHttp = err;
    }
    expect(caughtHttp).toBeInstanceOf(GeminiReviewError);
    expect((caughtHttp as GeminiReviewError).status).toBe(401);
    expect((caughtHttp as Error).message).not.toContain(apiKey);
    expect((caughtHttp as Error).message).not.toContain(encodedKey);
    expect((caughtHttp as Error).message).toContain('[REDACTED]');

    const networkErrorFetch = vi.fn(async () => {
      throw new Error(`Socket error using key ${apiKey}`);
    });

    await expect(
      reviewDiffWithGemini(diff, {
        apiKey,
        fetch: networkErrorFetch as unknown as typeof globalThis.fetch,
      })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof GeminiReviewError &&
        !err.message.includes(apiKey) &&
        err.message.includes('[REDACTED]')
      );
    });
  });

  it('validates options and rejects malformed or blocked Gemini responses', async () => {
    const { diff } = await buildSampleDiff();

    await expect(reviewDiffWithGemini(diff, { apiKey: '   ' })).rejects.toThrow(GeminiReviewError);
    await expect(
      reviewDiffWithGemini(diff, {
        apiKey,
        model: 'gemini-2.5-flash?key=injected',
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      })
    ).rejects.toThrow(GeminiReviewError);
    await expect(
      reviewDiffWithGemini(diff, {
        apiKey,
        baseUrl: 'http://example.com/v1beta',
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      })
    ).rejects.toThrow(GeminiReviewError);
    await expect(
      reviewDiffWithGemini(diff, {
        apiKey,
        timeoutMs: 0,
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      })
    ).rejects.toThrow(GeminiReviewError);

    const blockedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), { status: 200 })
    );
    await expect(
      reviewDiffWithGemini(diff, {
        apiKey,
        fetch: blockedFetch as unknown as typeof globalThis.fetch,
      })
    ).rejects.toThrow('SAFETY');

    const badSchemaFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ summary: 'ok', findings: [{ file: 'x.ts', severity: 'fatal', title: 't', detail: 'd' }] }) }],
              },
            },
          ],
        }),
        { status: 200 }
      )
    );
    await expect(
      reviewDiffWithGemini(diff, {
        apiKey,
        fetch: badSchemaFetch as unknown as typeof globalThis.fetch,
      })
    ).rejects.toThrow('invalid severity');
  });

  it('short-circuits empty diffs without calling fetch', async () => {
    const mockFetch = vi.fn();
    const res = await reviewDiffWithGemini(
      {
        baseTreeOid: 'a'.repeat(40),
        targetTreeOid: 'a'.repeat(40),
        files: [],
        includedFiles: [],
        diff: '',
        totalBytes: 0,
        totalLines: 0,
        truncated: false,
        hunksByFile: {},
      },
      { apiKey, fetch: mockFetch as unknown as typeof globalThis.fetch }
    );

    expect(mockFetch).not.toHaveBeenCalled();
    expect(res.findings).toEqual([]);
    expect(res.verifiedCount).toBe(0);
  });

  it('extracts and semantically reviews a cross-PR conflict pair across both diffs', async () => {
    const { fixture, runner } = makeFixture();
    fixture.commitFile(
      'src/config.ts',
      'export const timeoutMs = 5000;\nexport const retries = 3;\n',
      'base config'
    );
    const baseTree = fixture.getTreeOid('HEAD');

    fixture.createBranch('pr-10');
    fixture.checkout('pr-10');
    fixture.commitFile(
      'src/config.ts',
      'export const timeoutMs = 10000;\nexport const retries = 3;\n',
      'increase timeout'
    );
    const prATree = fixture.getTreeOid('HEAD');

    fixture.checkout('main');
    fixture.createBranch('pr-11');
    fixture.checkout('pr-11');
    fixture.commitFile(
      'src/config.ts',
      'export const timeoutMs = 1500;\nexport const retries = 3;\n',
      'lower timeout'
    );
    fixture.commitFile('src/retry.ts', 'export const backoff = true;\n', 'add retry helper');
    const prBTree = fixture.getTreeOid('HEAD');

    const pairDiff = await extractConflictPairDiff(runner, baseTree, prATree, prBTree, {
      maxDiffBytes: 8192,
    });

    expect(pairDiff.diffA.includedFiles).toEqual(['src/config.ts']);
    expect(pairDiff.diffB.includedFiles).toEqual(['src/config.ts', 'src/retry.ts']);

    let promptText = '';
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        contents: Array<{ parts: Array<{ text: string }> }>;
      };
      promptText = body.contents[0].parts[0].text;
      return createGeminiJsonResponse({
        summary:
          'PR #10 increases timeoutMs to 10000 while PR #11 lowers it to 1500 in src/config.ts, creating a direct semantic conflict on retry timing.',
        findings: [
          {
            file: 'src/config.ts',
            severity: 'critical',
            line: 1,
            title: 'Conflicting timeoutMs values',
            detail: 'Agree on one timeoutMs value before merging both PRs.',
          },
          {
            file: 'src/retry.ts',
            severity: 'info',
            line: 1,
            title: 'Dependent backoff flag',
            detail: 'Backoff behavior in PR #11 assumes the shorter timeoutMs.',
          },
          {
            file: 'src/unknown.ts',
            severity: 'warning',
            title: 'Hallucinated file',
            detail: 'Should be rejected.',
          },
        ],
      });
    });

    const result = await reviewConflictPairWithGemini(pairDiff, {
      apiKey,
      fetch: mockFetch as unknown as typeof globalThis.fetch,
      prANumber: 10,
      prATitle: 'Raise timeout',
      prBNumber: 11,
      prBTitle: 'Lower timeout with backoff',
      conflictSummary: 'CONFLICT (content): src/config.ts',
    });

    expect(promptText).toContain('PR #10 (Raise timeout)');
    expect(promptText).toContain('PR #11 (Lower timeout with backoff)');
    expect(promptText).toContain('<diff_a>');
    expect(promptText).toContain('<diff_b>');
    expect(result.summary).toContain('PR #10 increases timeoutMs');
    expect(result.verifiedCount).toBe(2);
    expect(result.unverifiedCount).toBe(1);
    expect(result.findings[0].verified).toBe(true);
    expect(result.findings[1].verified).toBe(true);
    expect(result.findings[2].verified).toBe(false);
  });
});
