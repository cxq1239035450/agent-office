import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { LibSQLStore } from '@mastra/libsql';
import { z } from 'zod';
import { resolve } from 'node:path';
import { defineDevelopmentTestingWorkflow } from './development-testing.mjs';

const reviewer = new Agent({
  id: 'reviewer',
  name: '方案评审专员',
  instructions:
    '基于收到的任务材料评审方案，列出证据、待确认项和可执行建议。需要更多文件时说明需要哪些内容。',
  model: 'openai/gpt-4o-mini',
});

export const mastra = new Mastra({
  agents: { reviewer },
  workflows: {
    'development-independent-test': defineDevelopmentTestingWorkflow({
      createWorkflow,
      createStep,
      z,
    }),
  },
  storage: new LibSQLStore({
    id: 'studio-workflow-storage',
    url:
      'file:' +
      resolve(process.env.AGENT_OFFICE_STUDIO_DB || 'studio-workflows.sqlite')
        .replaceAll('\\', '/')
        .split('/')
        .map(encodeURIComponent)
        .join('/'),
  }),
  server: { host: '127.0.0.1', port: 4111 },
});
