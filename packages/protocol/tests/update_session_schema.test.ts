import { describe, expect, expectTypeOf, it } from 'vitest';

import { updateSessionSchema, type UpdateSessionBodyType } from '../src/index.js';

describe('updateSessionSchema', (): void => {
  it('infers UpdateSessionBodyType as { discoverable: boolean }', (): void => {
    expectTypeOf<UpdateSessionBodyType>().toEqualTypeOf<{ discoverable: boolean }>();
  });

  it('accepts a boolean discoverable flag', (): void => {
    const enabled = updateSessionSchema.safeParse({ discoverable: true });
    expect(enabled.success).toBe(true);
    if (enabled.success) {
      expect(enabled.data).toEqual({ discoverable: true });
    }

    const disabled = updateSessionSchema.safeParse({ discoverable: false });
    expect(disabled.success).toBe(true);
    if (disabled.success) {
      expect(disabled.data).toEqual({ discoverable: false });
    }
  });

  it('rejects missing or non-boolean discoverable values', (): void => {
    const invalidBodies: unknown[] = [
      {},
      { discoverable: undefined },
      { discoverable: null },
      { discoverable: 'true' },
      { discoverable: 'false' },
      { discoverable: 1 },
      { discoverable: 0 },
    ];

    for (const body of invalidBodies) {
      expect(updateSessionSchema.safeParse(body).success).toBe(false);
    }
  });

  it('rejects extra properties as a strict object', (): void => {
    expect(updateSessionSchema.safeParse({ discoverable: true, name: 'Studio' }).success).toBe(false);
    expect(updateSessionSchema.safeParse({ discoverable: false, extra: 1 }).success).toBe(false);
  });

  it('rejects non-object payloads', (): void => {
    const invalidPayloads: unknown[] = [null, undefined, true, 'true', 123, []];

    for (const payload of invalidPayloads) {
      expect(updateSessionSchema.safeParse(payload).success).toBe(false);
    }
  });
});
