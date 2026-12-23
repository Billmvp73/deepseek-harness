/**
 * Compose the bundle's shipped patch through the profile patch path and the Loader over real storage, Session
 * persistence, Workspaces, presets, the production Session controller, and the production agent loop. Tool plugins
 * unrelated to the bundle are stand-ins; `bash` records its calls.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import WorktreeService from '@deepseek-ai/dsh-experimental-worktree'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { bundlePatchPaths, loadOverlayPatches, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as Persona from '@deepseek-ai/dsh-persona'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { defineTool } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { vi } from 'vitest'
import { textResponse, toolCallResponse } from '../../../../core/agent-loop/tests/mock-adapter.ts'
import { createSessionTestController } from '../../../../api/session-controller/tests/test-remote.ts'
import * as Superagent from '../../src/index.ts'
import * as SuperagentTools from '../../src/tools.ts'

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url))

/** One scripted model answer. */
export type Reply =
  | { readonly text: string }
  | { readonly tool: string; readonly args: object }
  | { readonly error: string }
  | { readonly hang: true }

/** What a script sees of one model request. */
export interface ModelRequest {
  /** Whether the request comes from a main conversation. */
  readonly main: boolean
  readonly tools: readonly string[]
  /** Text of every message the model received, in order. */
  readonly texts: readonly string[]
  readonly model: string
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: ModelRequest[] = []
  private calls = 0

  constructor(private readonly script: (request: ModelRequest) => Reply) { super() }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const tools = (options.tools ?? []).map(tool => tool.name)
    const request: ModelRequest = {
      main: tools.includes('task_create'),
      tools,
      texts: options.messages.map(message => message.content.map(block => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')),
      model: options.model,
    }
    this.requests.push(request)
    const reply = this.script(request)
    if ('text' in reply) yield* textResponse(reply.text)
    else if ('tool' in reply) yield* toolCallResponse(`call-${String(++this.calls)}`, reply.tool, reply.args)
    else if ('error' in reply) yield { type: 'finish', reason: { kind: 'error', failure: { message: reply.error, code: 'INVALID_REQUEST' } } }
    else await new Promise((_resolve, reject) => { options.signal?.addEventListener('abort', () => { reject(options.signal?.reason as Error) }, { once: true }) })
  }
}

/** A running composition. */
export interface Run {
  readonly ctx: Context
  readonly main: Agent
  readonly requests: readonly ModelRequest[]
  /** Commands that reached the stand-in `bash` tool. */
  readonly commands: string[]
  readonly workspace: string
  readonly stop: () => Promise<void>
}

/** Options of {@link boot}. */
export interface BootOptions {
  /** Host root of an earlier run, whose stored state this run continues. */
  readonly root?: string
  /** Services provided before the bundle loads. */
  readonly before?: (ctx: Context) => void | Promise<void>
  /** Prepares the project directory and mounts the services a Git checkout needs; without it no task gets one. */
  readonly checkouts?: (workspace: string) => Promise<void>
  /** Overrides of the bundle's rows. */
  readonly patch?: Parameters<typeof mountRootInclude>[2]
  /** Whether the main conversation belongs to a Workspace; true by default. */
  readonly attach?: boolean
}

const cleanups: Array<() => Promise<void>> = []

/** Stop every composition of the finished test and delete its files. */
export async function cleanup(): Promise<void> {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
}

/**
 * Create a Host root that {@link cleanup} deletes.
 * @returns its path.
 */
export async function hostRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-superagent-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/**
 * Start one Host with the bundle and a main conversation.
 * @param script - answers every model request.
 * @param options - stored state and extra services.
 * @returns the running composition.
 */
export async function boot(script: (request: ModelRequest) => Reply, options: BootOptions = {}): Promise<Run> {
  const root = options.root ?? await hostRoot()
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const adapter = new ScriptedAdapter(script)
  const commands: string[] = []
  const ctx = new Context()
  let stopped: Promise<void> | undefined
  const stop = (): Promise<void> => stopped ??= ctx.fiber.dispose()
  cleanups.push(stop)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  await ctx.plugin(Loader)
  await ctx.plugin(AgentPresetRegistry, { default: 'superagent' })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry, {})
  await ctx.plugin(TypertRegistry)
  await createSessionTestController(ctx, { cwd: workspace, defaultModelSelection: () => ({ provider: 'mock', model: 'default-model' }) })
  if (options.checkouts !== undefined) {
    await options.checkouts(workspace)
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalSandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access' })
    await ctx.plugin(WorkingDirectoryService)
  }
  await options.before?.(ctx)
  const bash = {
    name: 'bash-stand-in',
    inject: ['tools'],
    apply(scope: Context) {
      scope.tools.register(defineTool({
        name: 'bash',
        description: 'Run a command.',
        parameters: { command: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: (args) => { commands.push(args.command); return Promise.resolve('ran') },
      }))
    },
  }
  // A deployment-wide shell tool, which a main conversation would inherit without the bundle's restriction.
  await ctx.plugin(bash)
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-superagent', Superagent],
    ['@deepseek-ai/dsh-superagent/tools', SuperagentTools],
    ['@deepseek-ai/dsh-agent-preset', AgentPreset],
    ['@deepseek-ai/dsh-persona', Persona],
    ['@deepseek-ai/dsh-tool-bash', bash],
    ...(options.checkouts === undefined ? [] : [['@deepseek-ai/dsh-experimental-worktree', WorktreeService] as const]),
  ])
  ctx.loader.internal = {
    version: 'v2',
    import: (specifier: string) => Promise.resolve(modules.get(specifier) ?? { name: specifier, apply() {} }),
  } as never
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, '[]\n')
  const manifest = JSON.parse(await readFile(join(PACKAGE_DIR, 'package.json'), 'utf8')) as { dsh: { bundle: { patch: string } } }
  const patches = bundlePatchPaths(PACKAGE_DIR, manifest.dsh.bundle).flatMap(file => loadOverlayPatches('superagent spec', file))
  await mountRootInclude(ctx, configPath, [...patches, ...options.patch ?? []])
  await ctx.loader.await()

  const id = brandString<SessionId>('main')
  const stored = await ctx.sessionPersistence.stat(id)
  if (stored === undefined) {
    const location = options.attach === false ? { cwd: workspace } : { workspaceId: (await ctx.workspaceRegistry.create(workspace)).id }
    await ctx.sessionController.create({ ...location, sessionId: id, agentPreset: 'superagent' })
  }
  const main = await agentOf(ctx, id)
  return { ctx, main, requests: adapter.requests, commands, workspace, stop }
}

/**
 * Restore the Agent of a Session.
 * @param ctx - running composition.
 * @param id - Session identity.
 * @returns its Agent.
 */
export async function agentOf(ctx: Context, id: SessionId): Promise<Agent> {
  const found = await ctx.sessionController.resolveAgent(id)
  if ('error' in found) throw found.error
  return found.agent
}

/**
 * Send one message as the person.
 * @param agent - recipient.
 * @param text - message text.
 */
export function say(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/**
 * Call a tool as an Agent, through the executor and without a model.
 * @param ctx - running composition.
 * @param agent - calling Agent, or none.
 * @param name - tool name.
 * @param args - tool arguments.
 * @returns the tool result.
 */
export function call(ctx: Context, agent: Agent | undefined, name: string, args: object = {}) {
  return executeToolFixture(ctx, {
    name, callId: ToolCallId(`direct-${name}`), arguments: args, signal: new AbortController().signal, ...(agent === undefined ? {} : { agent }),
  })
}

/**
 * Read the bundle's messages a Session received.
 * @param agent - recipient.
 * @returns their events and texts in order.
 */
export function deliveries(agent: Agent): Array<{ event: string; text: string }> {
  return agent.session.snapshotEvents().flatMap((event: SessionEvent) => (event.type === 'user/message' && event.data.source.kind === 'superagent'
    ? [{ event: event.data.source.event, text: event.data.content.map(block => (block.type === 'text' ? block.text : '')).join('') }]
    : []))
}

/**
 * Wait for an assertion that several asynchronous Turns lead to.
 * @param assertion - retried until it passes.
 * @returns after it passes.
 */
export function eventually(assertion: () => void): Promise<void> {
  return vi.waitFor(assertion, { timeout: 10_000 })
}
