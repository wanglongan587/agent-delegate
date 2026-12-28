import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADAPTER_IDS } from '../domain/enums.js';
import {
  CODEX_EXEC_FALLBACK_CAPABILITIES,
  computeQuotaAdmission,
  DEFAULT_DRIVER_CAPABILITIES,
  DoctorReportSchema,
  DriverCapabilitiesSchema,
  findAdapterDoctorStatus,
  OPENCODE_RUN_FALLBACK_CAPABILITIES,
  QuotaSnapshotSchema,
  QuotaWindowSchema,
  RawLogPointerSchema,
  windowParallelLimit,
} from './index.js';

const NOW_ISO = '2026-11-26T09:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

describe('DriverCapabilities & RawLogPointer', () => {
  it('validates DEFAULT_DRIVER_CAPABILITIES for all 4 adapters and fallback capability profiles', () => {
    for (const adapterId of ADAPTER_IDS) {
      const caps = DriverCapabilitiesSchema.parse(DEFAULT_DRIVER_CAPABILITIES[adapterId]);
      if (adapterId === 'pi') {
        assert.deepEqual(caps, {
          interactiveApproval: false,
          mcpStreamableHttp: false,
          mcpStdio: false,
          persistentProcess: false,
        });
      } else {
        assert.deepEqual(caps, {
          interactiveApproval: true,
          mcpStreamableHttp: true,
          mcpStdio: true,
          persistentProcess: true,
        });
      }
    }

    assert.equal(
      DriverCapabilitiesSchema.parse(CODEX_EXEC_FALLBACK_CAPABILITIES).interactiveApproval,
      false,
    );
    assert.equal(
      DriverCapabilitiesSchema.parse(OPENCODE_RUN_FALLBACK_CAPABILITIES).persistentProcess,
      false,
    );

    assert.equal(
      DriverCapabilitiesSchema.safeParse({
        interactiveApproval: 'true',
        mcpStreamableHttp: true,
        mcpStdio: true,
        persistentProcess: true,
      }).success,
      false,
    );
  });

  it('validates RawLogPointer non-negative integer byte offsets and rejects negative/float/NaN', () => {
    assert.deepEqual(
      RawLogPointerSchema.parse({
        filePath: '/state/logs/r1/agent.jsonl',
        byteOffset: 0,
        byteLength: 0,
      }),
      {
        filePath: '/state/logs/r1/agent.jsonl',
        byteOffset: 0,
        byteLength: 0,
      },
    );
    assert.equal(
      RawLogPointerSchema.parse({
        filePath: '/state/logs/r1/agent.jsonl',
        byteOffset: 4096,
        byteLength: 182,
      }).byteOffset,
      4096,
    );

    assert.equal(
      RawLogPointerSchema.parse({
        filePath: '/state/logs/r1/agent.jsonl',
        byteOffset: Number.MAX_SAFE_INTEGER,
        byteLength: Number.MAX_SAFE_INTEGER,
      }).byteOffset,
      Number.MAX_SAFE_INTEGER,
    );

    for (const bad of [
      { filePath: '', byteOffset: 0, byteLength: 10 },
      { filePath: '   ', byteOffset: 0, byteLength: 10 },
      { filePath: '/a', byteOffset: -1, byteLength: 10 },
      { filePath: '/a', byteOffset: 0, byteLength: -5 },
      { filePath: '/a', byteOffset: 1.5, byteLength: 10 },
      { filePath: '/a', byteOffset: 0, byteLength: Number.NaN },
      { filePath: '/a', byteOffset: 2 ** 53, byteLength: 10 },
      { filePath: '/a', byteOffset: 0, byteLength: 2 ** 53 },
    ]) {
      assert.equal(RawLogPointerSchema.safeParse(bad).success, false);
    }
  });
});

describe('QuotaWindow, QuotaSnapshot & computeQuotaAdmission', () => {
  it('enforces QuotaWindow bounds and exact conservative admission math', () => {
    const resetIn60m = new Date(NOW_MS + 60 * 60 * 1000).toISOString();
    const resetIn10m = new Date(NOW_MS + 10 * 60 * 1000).toISOString();

    const makeWin = (usedPercent: number, resetsAt: string | null = resetIn60m) =>
      QuotaWindowSchema.parse({
        usedPercent,
        windowDurationMins: 300,
        resetsAt,
      });

    // < 50% -> 4
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(0), nowMs: NOW_MS }).recommendedMaxParallel,
      4,
    );
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(20), nowMs: NOW_MS }).recommendedMaxParallel,
      4,
    );
    // 50..69% -> 3
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(50), nowMs: NOW_MS }).recommendedMaxParallel,
      3,
    );
    // 70..84% -> 2 (resetting in 60m)
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(72, resetIn60m), nowMs: NOW_MS })
        .recommendedMaxParallel,
      2,
    );
    // 70..84% resetting within 30m -> boosted to 3!
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(72, resetIn10m), nowMs: NOW_MS })
        .recommendedMaxParallel,
      3,
    );
    // >= 85% resetting within 30m -> NO boost, remains 1!
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(85, resetIn10m), nowMs: NOW_MS })
        .recommendedMaxParallel,
      1,
    );
    assert.equal(
      computeQuotaAdmission({ primary: makeWin(90, resetIn60m), nowMs: NOW_MS })
        .recommendedMaxParallel,
      1,
    );
    // >= 95% (default blockPercent) -> blocked, 0
    const blockedHigh = computeQuotaAdmission({ primary: makeWin(97), nowMs: NOW_MS });
    assert.equal(blockedHigh.blocked, true);
    assert.equal(blockedHigh.recommendedMaxParallel, 0);
    assert.match(blockedHigh.blockedReason ?? '', /97%/);

    // ordinaryUsageAllowed === false -> blocked, 0
    const blockedFlag = computeQuotaAdmission({
      primary: makeWin(10),
      ordinaryUsageAllowed: false,
      nowMs: NOW_MS,
    });
    assert.equal(blockedFlag.blocked, true);
    assert.equal(blockedFlag.recommendedMaxParallel, 0);
    assert.equal(blockedFlag.blockedReason, 'Codex reports a reached quota limit');

    // Invalid QuotaWindow boundaries rejected
    for (const bad of [
      { usedPercent: -0.1, windowDurationMins: 60, resetsAt: null },
      { usedPercent: 100.1, windowDurationMins: 60, resetsAt: null },
      { usedPercent: Number.NaN, windowDurationMins: 60, resetsAt: null },
      { usedPercent: 25, windowDurationMins: 0, resetsAt: null },
      { usedPercent: 25, windowDurationMins: -5, resetsAt: null },
      { usedPercent: 25, windowDurationMins: 2 ** 53, resetsAt: null },
      { usedPercent: 25, windowDurationMins: 60, resetsAt: 'not-a-date' },
      { usedPercent: 25, windowDurationMins: 60, resetsAt: '2026-02-30T00:00:00Z' },
    ]) {
      assert.equal(QuotaWindowSchema.safeParse(bad).success, false);
    }

    // Runtime RangeError guards: NaN in primary must NEVER bypass 99% secondary blockPercent
    assert.throws(
      () =>
        computeQuotaAdmission({
          primary: { usedPercent: Number.NaN, windowDurationMins: 300, resetsAt: null },
          secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: null },
          nowMs: NOW_MS,
        }),
      RangeError,
    );
    assert.throws(
      () => computeQuotaAdmission({ primary: makeWin(20), nowMs: Number.NaN }),
      RangeError,
    );
    assert.throws(
      () =>
        computeQuotaAdmission({
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: '2026-02-30T00:00:00Z' },
          nowMs: NOW_MS,
        }),
      RangeError,
    );
    assert.throws(
      () =>
        computeQuotaAdmission({
          primary: { usedPercent: 101, windowDurationMins: 300, resetsAt: null },
          nowMs: NOW_MS,
        }),
      RangeError,
    );
    assert.throws(
      () =>
        windowParallelLimit(
          { usedPercent: Number.NaN, windowDurationMins: 300, resetsAt: null },
          NOW_MS,
        ),
      RangeError,
    );
    assert.throws(() => windowParallelLimit(makeWin(20), Number.POSITIVE_INFINITY), RangeError);
    assert.throws(
      () =>
        windowParallelLimit(
          { usedPercent: 20, windowDurationMins: 300, resetsAt: 'invalid-iso' },
          NOW_MS,
        ),
      RangeError,
    );

    const snap = QuotaSnapshotSchema.parse({
      adapterId: 'codex',
      fetchedAt: NOW_ISO,
      primary: makeWin(40),
      secondary: null,
      recommendedMaxParallel: 4,
      blocked: false,
      blockedReason: null,
      blockPercent: 95,
    });
    assert.equal(snap.adapterId, 'codex');
  });
});

describe('DoctorReport & findAdapterDoctorStatus', () => {
  it('validates DoctorReport when CLIs are missing (installed: false) and when installed with quota', () => {
    const missingReport = DoctorReportSchema.parse({
      ok: true,
      scannedAt: NOW_ISO,
      host: {
        platform: 'linux',
        arch: 'x64',
        release: '6.8.0',
        nodeVersion: 'v22.23.5',
        isWsl: false,
      },
      supervisorBackend: 'subreaper',
      sqliteWal: true,
      stateDir: '/state',
      git: {
        installed: true,
        executablePath: '/usr/bin/git',
        version: '2.43.0',
      },
      adapters: ADAPTER_IDS.map((adapterId) => ({
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown' as const,
        availableModels: [],
        capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
      })),
    });
    assert.equal(missingReport.adapters.length, 5);
    assert.equal(findAdapterDoctorStatus(missingReport, 'pi')?.installed, false);

    const installedReport = DoctorReportSchema.parse({
      ...missingReport,
      adapters: ADAPTER_IDS.map((adapterId) => ({
        adapterId,
        installed: true,
        executablePath: `/usr/local/bin/${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated' as const,
        credentialSource: 'file:~/.auth.json',
        availableModels: ['default'],
        capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
        ...(adapterId === 'codex'
          ? {
              quota: {
                adapterId: 'codex' as const,
                fetchedAt: NOW_ISO,
                primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: null },
                secondary: null,
                recommendedMaxParallel: 4,
                blocked: false,
              },
            }
          : {}),
      })),
    });
    assert.equal(
      findAdapterDoctorStatus(installedReport, 'codex')?.quota?.recommendedMaxParallel,
      4,
    );

    assert.equal(
      DoctorReportSchema.safeParse({
        ...missingReport,
        supervisorBackend: 'unknown_backend',
      }).success,
      false,
    );
  });
});
