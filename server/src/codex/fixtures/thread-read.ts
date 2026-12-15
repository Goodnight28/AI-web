import type { ThreadReadResponse } from '../gen/v2/ThreadReadResponse.ts';

/** Полный валидный ответ `thread/read` (includeTurns) по сгенерированным типам: два хода, все показываемые виды элементов. */
export const threadRead = {
  thread: {
    id: 'th1',
    sessionId: 'th1',
    forkedFromId: null,
    parentThreadId: null,
    preview: 'покажи файлы',
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'legacy',
    modelProvider: 'openai',
    model: null,
    reasoningEffort: null,
    createdAt: 1760000000,
    updatedAt: 1760000105,
    recencyAt: null,
    status: {
      type: 'idle'
    },
    path: null,
    cwd: '/tmp/p',
    cliVersion: '0.0.0-test',
    originator: null,
    source: 'appServer',
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [
      {
        id: 't1',
        rootTurnId: null,
        clientTurnId: null,
        items: [
          {
            type: 'userMessage',
            id: 'um1',
            clientId: 'c1',
            content: [
              {
                type: 'text',
                text: 'покажи файлы',
                text_elements: []
              }
            ]
          },
          {
            type: 'reasoning',
            id: 'r1',
            summary: [
              'Смотрю каталог'
            ],
            content: []
          },
          {
            type: 'commandExecution',
            id: 'cmd1',
            pluginId: null,
            scriptPath: null,
            command: 'ls',
            cwd: '/tmp/p',
            processId: null,
            source: 'agent',
            status: 'completed',
            commandActions: [],
            aggregatedOutput: 'a.txt\nb.txt\n',
            exitCode: 0,
            durationMs: 12
          },
          {
            type: 'commandExecution',
            id: 'cmd2',
            pluginId: null,
            scriptPath: null,
            command: 'cat nope',
            cwd: '/tmp/p',
            processId: null,
            source: 'agent',
            status: 'failed',
            commandActions: [],
            aggregatedOutput: 'cat: nope: No such file or directory\n',
            exitCode: 1,
            durationMs: 12
          },
          {
            type: 'agentMessage',
            moderation: null,
            id: 'am1',
            text: 'Готово',
            phase: null,
            memoryCitation: null,
            delivery: null,
            questions: null
          }
        ],
        itemsView: 'full',
        status: 'completed',
        error: null,
        startedAt: 1760000000,
        completedAt: 1760000005,
        durationMs: 5000
      },
      {
        id: 't2',
        rootTurnId: null,
        clientTurnId: null,
        items: [
          {
            type: 'userMessage',
            id: 'um2',
            clientId: null,
            content: [
              {
                type: 'text',
                text: 'поправь',
                text_elements: []
              }
            ]
          },
          {
            type: 'fileChange',
            id: 'fc1',
            status: 'completed',
            changes: [
              {
                path: '/tmp/p/a.txt',
                kind: {
                  type: 'update',
                  move_path: null
                },
                diff: '@@ -1 +1 @@\n-a\n+b\n'
              }
            ]
          },
          {
            type: 'fileChange',
            id: 'fc2',
            status: 'completed',
            changes: [
              {
                path: '/tmp/p/new.txt',
                kind: {
                  type: 'add'
                },
                diff: 'hello\n'
              }
            ]
          },
          {
            type: 'mcpToolCall',
            environmentId: null,
            id: 'mcp1',
            server: 'docs',
            tool: 'search',
            status: 'completed',
            arguments: {
              q: 'x'
            },
            appContext: null,
            mcpAppUi: null,
            pluginId: null,
            readOnlyHint: null,
            result: {
              content: [
                {
                  type: 'text',
                  text: 'найдено 3'
                }
              ],
              structuredContent: null,
              _meta: null
            },
            error: null,
            durationMs: 4
          },
          {
            type: 'webSearch',
            id: 'ws1',
            query: 'node 24',
            action: {
              type: 'search',
              query: 'node 24',
              queries: null
            },
            results: null
          },
          {
            type: 'plan',
            id: 'pl1',
            text: '1. Прочитать\n- Починить\n'
          },
          {
            type: 'collabAgentToolCall',
            id: 'co1',
            tool: 'spawnAgent',
            status: 'completed',
            senderThreadId: 'th1',
            receiverThreadIds: [
              'th2'
            ],
            prompt: 'найди баг',
            model: null,
            reasoningEffort: null,
            agentsStates: {
              'th2': {
                status: 'completed',
                message: 'нашёл'
              }
            }
          },
          {
            type: 'imageView',
            id: 'iv1',
            path: '/tmp/p/x.png'
          },
          {
            type: 'contextCompaction',
            id: 'cc1'
          },
          {
            type: 'agentMessage',
            moderation: null,
            id: 'am2',
            text: 'Сделано',
            phase: null,
            memoryCitation: null,
            delivery: null,
            questions: null
          }
        ],
        itemsView: 'full',
        status: 'completed',
        error: null,
        startedAt: 1760000100,
        completedAt: 1760000105,
        durationMs: 5000
      }
    ]
  }
} satisfies ThreadReadResponse;
