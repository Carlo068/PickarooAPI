import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, Kind } from 'graphql';

const schema = parse(readFileSync(new URL('../../src/schema.graphql', import.meta.url), 'utf8'));

function typeDefinition(name) {
  return schema.definitions.find(definition =>
    (definition.kind === Kind.OBJECT_TYPE_DEFINITION || definition.kind === Kind.OBJECT_TYPE_EXTENSION)
    && definition.name.value === name);
}

test('password recovery exposes a neutral request result and a token redemption mutation', () => {
  const mutationFields = typeDefinition('Mutation').fields;
  const request = mutationFields.find(field => field.name.value === 'requestPasswordRecovery');
  const reset = mutationFields.find(field => field.name.value === 'resetPassword');
  const result = typeDefinition('PasswordRecoveryRequestResult');

  assert.ok(request, 'requestPasswordRecovery mutation exists');
  assert.ok(reset, 'resetPassword mutation exists');
  assert.ok(result, 'PasswordRecoveryRequestResult exists');
  assert.deepEqual(result.fields.map(field => field.name.value), ['accepted']);
  assert.equal(result.fields[0].type.kind, Kind.NON_NULL_TYPE);
  assert.equal(result.fields[0].type.type.name.value, 'Boolean');
});
