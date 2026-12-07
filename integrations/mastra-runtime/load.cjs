// Keep the native ESM imports here. The Nest server and its Electron bundle are CommonJS.
module.exports = async function loadSdk() {
  const [{ Mastra }, { createWorkflow, createStep }, { LibSQLStore }, { z }] =
    await Promise.all([
      import('@mastra/core/mastra'),
      import('@mastra/core/workflows'),
      import('@mastra/libsql'),
      import('zod'),
    ]);

  return { Mastra, createWorkflow, createStep, LibSQLStore, z };
};
