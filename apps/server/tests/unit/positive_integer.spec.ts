import { test } from '@japa/runner';

import { parsePositiveInteger } from '#start/positive_integer';

type DefaultCaseType = {
  label: string;
  raw: string | undefined;
  defaultValue: number;
};

type ValidCaseType = {
  label: string;
  raw: string;
  expected: number;
};

type InvalidCaseType = {
  label: string;
  varName: string;
  raw: string;
};

function captureParseError(name: string, raw: string | undefined, defaultValue: number): Error {
  try {
    parsePositiveInteger(name, raw, defaultValue);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error(`Expected Error, received ${String(error)}`, { cause: error });
  }
  throw new Error(`Expected parsePositiveInteger to throw for ${name}`);
}

test.group('parsePositiveInteger', (): void => {
  test('returns defaultValue when raw is undefined, empty, or only whitespace', ({ assert }): void => {
    const cases: readonly DefaultCaseType[] = [
      { label: 'undefined', raw: undefined, defaultValue: 50 },
      { label: 'empty string', raw: '', defaultValue: 10 },
      { label: 'single space', raw: ' ', defaultValue: 86_400 },
      { label: 'tabs and newlines', raw: '  \t\n  ', defaultValue: 1 },
    ];

    for (const testCase of cases) {
      const result = parsePositiveInteger('MAX_SESSIONS_PER_NETWORK', testCase.raw, testCase.defaultValue);
      assert.equal(result, testCase.defaultValue, testCase.label);
    }
  });

  test('parses whole numbers above zero and ignores surrounding spaces', ({ assert }): void => {
    const cases: readonly ValidCaseType[] = [
      { label: 'minimum positive integer', raw: '1', expected: 1 },
      { label: 'default-scale value', raw: '10', expected: 10 },
      { label: 'larger value', raw: '50', expected: 50 },
      { label: 'TTL-scale value', raw: '86400', expected: 86_400 },
      { label: 'leading and trailing spaces', raw: ' 60 ', expected: 60 },
      { label: 'leading and trailing tabs and newlines', raw: '\t42\n', expected: 42 },
      { label: 'maximum safe integer', raw: ' 9007199254740991 ', expected: 9_007_199_254_740_991 },
    ];

    for (const testCase of cases) {
      const result = parsePositiveInteger('MAX_SESSIONS_PER_NETWORK', testCase.raw, 999);
      assert.equal(result, testCase.expected, testCase.label);
    }
  });

  test('throws an Error naming the variable for zero, negative, fractional, malformed, or unsafe values', ({
    assert,
  }): void => {
    const cases: readonly InvalidCaseType[] = [
      { label: 'zero', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '0' },
      { label: 'multiple zeros', varName: 'MAX_WAITING_LISTENERS_PER_SESSION', raw: '000' },
      { label: 'negative integer', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '-5' },
      { label: 'negative zero', varName: 'MAX_WAITING_LISTENERS_PER_SESSION', raw: '-0' },
      { label: 'decimal', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '1.5' },
      { label: 'decimal with zero fraction', varName: 'TURN_TTL', raw: '1.0' },
      { label: 'scientific notation', varName: 'MAX_WAITING_LISTENERS_PER_SESSION', raw: '1e3' },
      { label: 'trailing letters', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '10x' },
      { label: 'alphabetic', varName: 'MAX_WAITING_LISTENERS_PER_SESSION', raw: 'abc' },
      { label: 'leading plus sign', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '+5' },
      { label: 'numeric separator', varName: 'MAX_WAITING_LISTENERS_PER_SESSION', raw: '10_000' },
      { label: 'internal space', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '10 000' },
      { label: '2^53 (not a safe integer)', varName: 'TURN_TTL', raw: '9007199254740992' },
      { label: 'above MAX_SAFE_INTEGER', varName: 'MAX_SESSIONS_PER_NETWORK', raw: '9007199254740993' },
      { label: '309-digit overflow', varName: 'MAX_WAITING_LISTENERS_PER_SESSION', raw: '9'.repeat(309) },
    ];

    for (const testCase of cases) {
      const error = captureParseError(testCase.varName, testCase.raw, 50);
      assert.instanceOf(error, Error, testCase.label);
      assert.isTrue(
        error.message.includes(testCase.varName),
        `Expected error message for ${testCase.label} to include ${testCase.varName}`,
      );
    }
  });
});
