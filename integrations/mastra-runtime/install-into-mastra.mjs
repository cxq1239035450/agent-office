import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Run manually on the host when the destination is outside the chat workspace.
const target = resolve(
  process.argv.find((arg) => arg.startsWith('--target='))?.slice(9) ||
    'D:/mastra/mastra-app',
);
const dryRun = process.argv.includes('--dry-run');
const source = join(
  dirname(fileURLToPath(import.meta.url)),
  'src/mastra/development-testing.mjs',
);
const indexPath = join(target, 'src/mastra/index.ts');
const original = await readFile(indexPath, 'utf8');
const workflowDir = join(target, 'src/mastra/workflows');
const implementation = await readFile(source, 'utf8');
const registration =
  "  workflows: { 'development-independent-test': developmentIndependentTest },";
const importLine =
  "import { developmentIndependentTest } from './workflows/development-independent-test';\n";
let updated = original;
if (!original.includes(importLine.trim())) {
  if (/\bworkflows\s*:/.test(original))
    throw new Error(
      'Existing workflows registry found; merge manually to preserve it.',
    );
  const marker = 'export const mastra = new Mastra({';
  if (original.split(marker).length !== 2)
    throw new Error('Unexpected entrypoint structure; no files changed.');
  updated = importLine + original.replace(marker, marker + '\n' + registration);
} else if (!original.includes(registration)) {
  throw new Error(
    'Partial or customized registration found; no files changed.',
  );
}
const wrapper = `import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { defineDevelopmentTestingWorkflow } from './development-testing.mjs';
export const developmentIndependentTest = defineDevelopmentTestingWorkflow({ createStep, createWorkflow, z });
`;
const declaration = `import { createWorkflow, createStep } from '@mastra/core/workflows';
import { z } from 'zod';
export declare function defineDevelopmentTestingWorkflow(sdk: {
  createWorkflow: typeof createWorkflow;
  createStep: typeof createStep;
  z: typeof z;
}): ReturnType<typeof createWorkflow>;
`;
if (dryRun) {
  console.log(
    JSON.stringify(
      {
        target,
        indexPath,
        files: [
          'development-testing.mjs',
          'development-testing.d.mts',
          'development-independent-test.ts',
        ],
        entrypointChanges: updated !== original,
        dryRun: true,
      },
      null,
      2,
    ),
  );
} else {
  await mkdir(workflowDir, { recursive: true });
  const backup = indexPath + '.backup-' + Date.now();
  await writeFile(backup, original, { flag: 'wx' });
  // Back up previous workflow files too, so a repeated installation is reversible.
  for (const [name, content] of [
    ['development-testing.mjs', implementation],
    ['development-testing.d.mts', declaration],
    ['development-independent-test.ts', wrapper],
  ]) {
    const destination = join(workflowDir, name);
    try {
      await copyFile(destination, destination + '.backup-' + Date.now());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await writeFile(destination, content, 'utf8');
  }
  // Register only after all module files exist; refuse to overwrite a concurrent edit.
  if ((await readFile(indexPath, 'utf8')) !== original)
    throw new Error(
      'Entrypoint changed during install; registration was not written.',
    );
  await writeFile(indexPath, updated, 'utf8');
  console.log('Installed development-independent-test. Backup: ' + backup);
  console.log(
    'Restart pnpm run dev in ' +
      target +
      ', then open http://localhost:4111/workflows',
  );
}
