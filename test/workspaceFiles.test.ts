import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseDocument } from '../src/core/parser';
import { WorkspaceFiles, uriOfPath } from '../src/workspaceFiles';

test('includes are followed relative to the including file, transitively and through cycles', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hvp-include-'));
  try {
    const write = (name: string, text: string) => {
      const file = path.join(root, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text, 'utf8');
      return uriOfPath(file);
    };
    const topText = 'plan top; feature f; subplan a; endfeature endplan\n`include "lib/a.hvp"\n`include "missing.hvp"\n';
    const topUri = write('top.hvp', topText);
    // Relative to lib/, not to top.hvp's directory; and back to top.hvp, a cycle.
    write('lib/a.hvp', 'plan a; feature f; subplan b; endfeature endplan\n`include "../shared/b.hvp"\n`include "../top.hvp"\n');
    write('shared/b.hvp', 'plan b; feature f; measure Line m; source = "x"; endmeasure endfeature endplan\n');
    write('unrelated.hvp', 'plan unrelated; endplan\n');

    const top = { uri: topUri, model: parseDocument(topText) };
    const files = new WorkspaceFiles(() => [top]);
    assert.equal(files.ready(), false);
    assert.equal(await files.load(), true);
    assert.equal(files.ready(), true);

    const index = files.current();
    assert.deepEqual(index.allPlans().map(p => p.name).sort(), ['a', 'b', 'top']);
    assert.equal(index.plans('unrelated').length, 0);
    assert.deepEqual(files.unresolvedIncludes(topUri, top.model).map(i => i.file), ['missing.hvp']);

    // A file created later is picked up once the client reports it.
    write('missing.hvp', 'plan late; endplan\n');
    assert.equal(await files.refresh([uriOfPath(path.join(root, 'missing.hvp'))]), true);
    assert.deepEqual(files.unresolvedIncludes(topUri, top.model), []);
    assert.equal(files.current().plans('late').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
