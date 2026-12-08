import { describe, it, expect, vi } from 'vitest';
import { toJsonSchema, type ToolParameters } from '@/server/llm/provider';

// allTools transitively imports the tool files, which pull in @/server/db/client
// (a real-DB guard that throws without DATABASE_URL). Stub it at the module boundary —
// this test only reflects over tool.parameters (pure data), it never executes a tool.
vi.mock('@/server/db/client', () => ({ db: {} }));

import { allTools } from '@/server/agent/tools';

describe('toJsonSchema', () => {
  it('lowercases types and recurses into properties, items, enum, required', () => {
    const gem: ToolParameters = {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'a name' },
        tags: { type: 'ARRAY', items: { type: 'STRING' } },
        kind: { type: 'STRING', enum: ['a', 'b'] },
      },
      required: ['name'],
    };
    expect(toJsonSchema(gem)).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'a name' },
        tags: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string', enum: ['a', 'b'] },
      },
      required: ['name'],
    });
  });

  it('maps nullable to a null union', () => {
    expect(toJsonSchema({ type: 'STRING', nullable: true })).toEqual({ type: ['string', 'null'] });
  });

  it('carries array length bounds, coercing the Gemini string form to a number', () => {
    const gem: ToolParameters = {
      type: 'OBJECT',
      properties: {
        // @google/genai types minItems/maxItems as strings ('1').
        blocks: { type: 'ARRAY', minItems: '1', maxItems: '6', items: { type: 'STRING' } },
      },
      required: ['blocks'],
    };
    expect(toJsonSchema(gem)).toEqual({
      type: 'object',
      properties: {
        blocks: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string' } },
      },
      required: ['blocks'],
    });
  });

  it('defaults a missing type to object', () => {
    expect(toJsonSchema({ properties: { a: { type: 'STRING' } } })).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
    });
  });
});

describe('toJsonSchema over every registered tool', () => {
  // The highest-risk path: a tool authoring a schema construct the converter doesn't
  // lower. Reflect EVERY registered tool's parameters and assert valid JSON Schema —
  // a future tool introducing an unmapped uppercase `Type.*` makes this fail.
  const VALID_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

  function assertValidJsonSchemaTypes(node: unknown, path: string): void {
    expect(node, `${path} should be an object`).toBeTypeOf('object');
    expect(node, `${path} should not be null`).not.toBeNull();
    const obj = node as Record<string, unknown>;

    if ('type' in obj) {
      const t = obj.type;
      const types = Array.isArray(t) ? t : [t];
      for (const member of types) {
        expect(typeof member, `${path}.type member should be a string`).toBe('string');
        expect(
          VALID_TYPES.has(member as string),
          `${path}.type '${String(member)}' is not a valid lowercase JSON-Schema type`,
        ).toBe(true);
      }
    }

    if (obj.items !== undefined) assertValidJsonSchemaTypes(obj.items, `${path}.items`);
    if (obj.properties !== undefined) {
      const props = obj.properties as Record<string, unknown>;
      for (const [k, v] of Object.entries(props)) {
        assertValidJsonSchemaTypes(v, `${path}.properties.${k}`);
      }
    }
  }

  it('has registered tools to reflect over', () => {
    expect(allTools.length).toBeGreaterThan(0);
  });

  for (const tool of allTools) {
    it(`produces valid JSON Schema for ${tool.name}`, () => {
      const schema = toJsonSchema(tool.parameters);
      expect(schema.type, `${tool.name} root type`).toBe('object');
      assertValidJsonSchemaTypes(schema, tool.name);
    });
  }
});
