/** Where tasks change files: their own Git checkouts, or the project directory one task at a time. */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { lstat, mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskFiles } from '../src/index.ts'
import { agentOf, boot, call, cleanup, deliveries, eventually, hostRoot, say, type BootOptions, type ModelRequest, type Reply, type Run } from './helpers/harness.ts'

vi.mock('node:fs/promises', { spy: true })

afterEach(async () => {
  vi.mocked(fsPromises.copyFile).mockReset()
  vi.mocked(fsPromises.cp).mockReset()
  await cleanup()
})

const { copyFile: realCopyFile } = await vi.importActual<typeof fsPromises>('node:fs/promises')
const execute = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
  })
  return stdout.trim()
}

/** Put files into a directory; a value of `-> x` makes a link to `x`. */
async function files(root: string, content: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(content)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    if (text.startsWith('-> ')) await symlink(text.slice(3), join(root, path))
    else await writeFile(join(root, path), text)
  }
}

/** A repository with one commit of `committed`, then the uncommitted `extra`. */
const repository = (committed: Record<string, string>, extra: Record<string, string> = {}) => async (workspace: string): Promise<void> => {
  await git(workspace, 'init', '-b', 'main')
  await files(workspace, committed)
  await git(workspace, 'add', '-A')
  await git(workspace, 'commit', '-m', 'initial')
  await files(workspace, extra)
}

/** Behave as on a filesystem that shares blocks, or as on one that does not, whatever the test filesystem supports. */
function blockSharing(run: Run, supported: boolean, command = supported): void {
  vi.mocked(fsPromises.copyFile).mockImplementation((source, target, mode) => {
    const forced = mode === fsPromises.constants.COPYFILE_FICLONE_FORCE
    return forced && !supported ? Promise.reject(new Error('ENOTSUP')) : realCopyFile(source, target)
  })
  const spawn = run.ctx.subprocess.spawn.bind(run.ctx.subprocess)
  const flag = command ? '-Rp' : '--unsupported'
  vi.spyOn(run.ctx.subprocess, 'spawn').mockImplementation(spec => spawn({
    ...spec, argv: spec.argv.map(part => (part === '--reflink=always' || part === '-cRp' ? flag : part)),
  }))
}

const hanging = (request: ModelRequest): Reply => (request.main ? { text: 'Noted.' } : { hang: true })
const start = (options: BootOptions, script: (request: ModelRequest) => Reply = hanging): Promise<Run> => boot(script, options)

const create = (run: Run, mode?: TaskFiles, title = 'Job') => run.ctx.superagent.create(
  run.main, { title, instructions: 'Do it.', ...(mode === undefined ? {} : { files: mode }) }, new AbortController().signal,
)

/** First message of a task's worker. */
async function assignment(run: Run, sessionId: Awaited<ReturnType<typeof create>>['sessionId']): Promise<string> {
  const worker = await agentOf(run.ctx, sessionId)
  await eventually(() => { expect(deliveries(worker)).toHaveLength(1) })
  return deliveries(worker)[0]!.text
}

describe('a project in Git', () => {
  it('gives each task its own branch and directory, and reports a branch without commits', async () => {
    const run = await start({ checkouts: repository({ 'a.txt': 'one\n' }) }, request => (
      request.main || request.texts.at(-1)!.startsWith('{') ? { text: 'Done.' } : { tool: 'task_report', args: { state: 'ready', summary: 'Changed.' } }))
    const base = await git(run.workspace, 'rev-parse', 'HEAD')
    const [first, second] = [await create(run), await create(run)]
    for (const task of [first, second]) {
      const path = join(run.workspace, '.agents/worktrees', task.id)
      expect(task).toMatchObject({ files: 'copy', checkout: { path, branch: task.id, baseCommit: base } })
      expect(await git(path, 'branch', '--show-current')).toBe(task.id)
      expect(run.ctx.workingDirectory.get((await agentOf(run.ctx, task.sessionId)).session)).toBe(path)
      expect(await assignment(run, task.sessionId)).toContain(`your own Git worktree ${path} on the new branch ${task.id}, which starts at commit ${base}`)
    }
    expect(await git(run.workspace, 'status', '--porcelain')).toBe('')
    await eventually(() => { expect(deliveries(run.main).map(({ text }) => text)).toContainEqual(expect.stringContaining(`Checked with Git: Its branch ${first.id} has no commits.`)) })
    const listed = await call(run.ctx, run.main, 'task_list')
    expect(listed.value).toMatchObject({ tasks: [{ files: 'copy', branch: first.id, worktree: first.checkout!.path }, { branch: second.id }] })
    await run.stop()
  })

  it('copies ignored files, keeps links as they are, and mentions uncommitted changes', async () => {
    const run = await start({ checkouts: repository(
      { '.gitignore': 'node_modules/\n.env\n', 'a.txt': 'one\n' },
      { '.env': 'KEY=1', 'node_modules/dep/index.js': 'dep', 'node_modules/self': '-> ../a.txt', 'a.txt': 'two\n', 'new.txt': 'new' },
    ) })
    blockSharing(run, true)
    const task = await create(run)
    const { path } = task.checkout!
    expect(await readFile(join(path, '.env'), 'utf8')).toBe('KEY=1')
    expect(await readFile(join(path, 'node_modules/dep/index.js'), 'utf8')).toBe('dep')
    expect(await readlink(join(path, 'node_modules/self'))).toBe('../a.txt')
    expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('one\n')
    expect(existsSync(join(path, '.agents'))).toBe(false)
    expect(await git(path, 'status', '--porcelain')).toBe('')
    const text = await assignment(run, task.sessionId)
    expect(text).toContain('has 2 uncommitted changed or new path(s)')
    expect(text).toContain('Copied from the project directory because Git ignores them: .env, node_modules.')
    expect(text).not.toContain('not copied')
  })

  it('leaves out directories and large files where blocks cannot be shared', async () => {
    const run = await start({
      checkouts: repository({ '.gitignore': 'node_modules/\n*.local\n' }, { 'small.local': '12', 'large.local': '12345', 'node_modules/x.js': 'x' }),
      patch: [{ id: 'superagent', config: { maxCopiedFileBytes: 4 } }],
    })
    blockSharing(run, false)
    const task = await create(run)
    expect(existsSync(join(task.checkout!.path, 'small.local'))).toBe(true)
    expect(existsSync(join(task.checkout!.path, 'node_modules'))).toBe(false)
    expect(await assignment(run, task.sessionId)).toContain('Ignored by Git and not copied: large.local, node_modules. Install or generate what you need.')
  })

  it('names a path whose copy failed, and leaves no part of it', async () => {
    const run = await start({ checkouts: repository({ '.gitignore': 'node_modules/\n*.local\n' }, { 'node_modules/x.js': 'x', 'x.local': 'x' }) })
    blockSharing(run, true, false)
    vi.mocked(fsPromises.cp).mockRejectedValueOnce(new Error('EACCES'))
    const task = await create(run)
    expect(existsSync(join(task.checkout!.path, 'node_modules'))).toBe(false)
    expect(await assignment(run, task.sessionId)).toContain('not copied: node_modules, x.local.')
  })

  it('keeps a committed file that the project directory now ignores', async () => {
    const run = await start({ checkouts: async (workspace) => {
      await repository({ '.gitignore': '*.local\n', 'x.txt': 'x' })(workspace)
      await writeFile(join(workspace, 'x.local'), 'committed')
      await git(workspace, 'add', '-f', 'x.local')
      await git(workspace, 'commit', '-m', 'second')
      await git(workspace, 'rm', '--cached', '-q', 'x.local')
      await writeFile(join(workspace, 'x.local'), 'mine')
    } })
    const task = await create(run)
    expect(await readFile(join(task.checkout!.path, 'x.local'), 'utf8')).toBe('committed')
  })

  it('copies nothing when that is switched off, and names a bounded number of paths', async () => {
    const run = await start({
      checkouts: repository({ '.gitignore': '*.local\n' }, Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`f${String(index).padStart(2, '0')}.local`, 'x']))),
      patch: [{ id: 'superagent', config: { carryIgnoredFiles: false } }],
    })
    const task = await create(run)
    expect(await assignment(run, task.sessionId)).toContain('f08.local, f09.local, and 2 more. Install')
  })

  it('removes a copied file that the checkout does not ignore', async () => {
    const run = await start({ checkouts: repository({ '.gitignore': '*.local\n' }, { '.gitignore': '*.local\n.env\n', '.env': 'KEY=1', 'x.local': 'x' }) })
    const task = await create(run)
    expect(existsSync(join(task.checkout!.path, '.env'))).toBe(false)
    expect(existsSync(join(task.checkout!.path, 'x.local'))).toBe(true)
    expect(await assignment(run, task.sessionId)).toContain('not copied: .env.')
  })

  it('copies nothing through a link of the checkout', async () => {
    const outside = await hostRoot()
    const run = await start({ checkouts: async (workspace) => {
      await repository({ '.gitignore': '*.local\n', 'linked': `-> ${outside}` })(workspace)
      await fsPromises.rm(join(workspace, 'linked'))
      await files(workspace, { 'linked/kept.txt': 'x', 'linked/x.local': 'secret' })
      await git(workspace, 'rm', '--cached', '-q', 'linked')
      await git(workspace, 'add', 'linked/kept.txt')
    } })
    const task = await create(run)
    expect((await lstat(join(task.checkout!.path, 'linked'))).isSymbolicLink()).toBe(true)
    expect(existsSync(join(outside, 'x.local'))).toBe(false)
    expect(await assignment(run, task.sessionId)).toContain('not copied: linked/x.local.')
  })

  it('does not recreate a directory that was never committed', async () => {
    const run = await start({ checkouts: repository({ '.gitignore': '*.local\n' }, { 'fresh/a.txt': 'a', 'fresh/x.local': 'x' }) })
    const task = await create(run)
    expect(existsSync(join(task.checkout!.path, 'fresh'))).toBe(false)
    expect(await assignment(run, task.sessionId)).toContain('not copied: fresh/x.local.')
  })

  it('uses the complete paths of an oversized list', async () => {
    const run = await start({ checkouts: repository({ '.gitignore': '*.local\n' }, { 'x.local': 'x' }) })
    const spawn = run.ctx.subprocess.spawn.bind(run.ctx.subprocess)
    vi.spyOn(run.ctx.subprocess, 'spawn').mockImplementation((spec) => {
      const child = spawn(spec)
      if (!spec.argv.includes('--ignored')) return child
      const stdout = { readFrom: () => ({ text: 'cut.local\0x.local\0', nextOffset: 18, lossy: true }) }
      vi.spyOn(child, 'collected', 'get').mockReturnValue({ stdout })
      return child
    })
    const task = await create(run)
    expect(await assignment(run, task.sessionId)).toContain('Git ignores them: x.local.')
  })

  it('keeps the place of a project below the repository root', async () => {
    const root = await hostRoot()
    const run = await start({ root, checkouts: async (workspace) => {
      await writeFile(join(workspace, 'p.txt'), 'p')
      await git(root, 'init', '-b', 'main')
      await git(root, 'add', 'workspace')
      await git(root, 'commit', '-m', 'initial')
    } })
    const task = await create(run)
    const path = join(root, '.agents/worktrees', task.id, 'workspace')
    expect(task.checkout!.path).toBe(path)
    expect(run.ctx.workingDirectory.get((await agentOf(run.ctx, task.sessionId)).session)).toBe(path)
  })

  it('lets a reading task use the project directory beside a direct one, and refuses a second direct one', async () => {
    const run = await start({ checkouts: repository({ 'a.txt': 'one\n' }) })
    const direct = await create(run, 'direct', 'Merge')
    const reading = await create(run, 'read')
    expect(reading).not.toHaveProperty('checkout')
    expect(await assignment(run, reading.sessionId)).toContain('do not change any file')
    expect(await assignment(run, direct.sessionId)).toContain('You work in the project directory itself. No other task')
    await expect(create(run, 'direct')).rejects.toMatchObject({ code: 'SUPERAGENT_DIRECTORY_BUSY', message: expect.stringContaining(`task "Merge" (${direct.id}, working)`) as string })
    expect((await create(run)).files).toBe('copy')
  })

  it('falls back to the project directory when the checkout cannot be created', async () => {
    const run = await start({ checkouts: repository({ 'a.txt': 'one\n' }), patch: [{ id: 'superagent-worktree', config: { directory: 'a.txt/pool' } }] })
    const task = await create(run)
    expect(task).toMatchObject({ files: 'direct', checkoutRefusal: expect.stringContaining('is not a directory') as string })
    expect(run.ctx.workingDirectory.get((await agentOf(run.ctx, task.sessionId)).session)).toBe(run.workspace)
  })

  it('passes on failures that are not refusals, and a cancellation', async () => {
    const run = await start({ checkouts: repository({ 'a.txt': 'one\n' }) })
    const failing = vi.spyOn(run.ctx.worktrees, 'create').mockRejectedValueOnce(new Error('defect'))
    await expect(create(run)).rejects.toThrow('defect')
    const control = new AbortController()
    failing.mockImplementationOnce(() => { control.abort(new Error('cancelled')); return Promise.reject(new Error('late')) })
    await expect(run.ctx.superagent.create(run.main, { title: 'Job', instructions: 'Do it.' }, control.signal)).rejects.toThrow('cancelled')
    expect(run.ctx.superagent.list(run.main)).toEqual([])
  })
})

describe('the check of finished work', () => {
  const report = (summary: string) => ({ tool: 'task_report', args: { state: 'ready', summary } })
  /** A project whose workers wait, so that the test commits and reports for them. */
  async function finishing() {
    const run = await start({ checkouts: repository({ 'a.txt': 'one\n', 'b.txt': 'one\n' }) })
    const commit = async (cwd: string, content: Record<string, string>) => {
      await files(cwd, content)
      await git(cwd, 'add', '-A')
      await git(cwd, 'commit', '-m', 'change')
    }
    const finish = async (task: Awaited<ReturnType<typeof create>>): Promise<string> => {
      const before = deliveries(run.main).length
      const result = await call(run.ctx, await agentOf(run.ctx, task.sessionId), 'task_report', report('Changed.').args)
      expect(result.isError).not.toBe(true)
      await eventually(() => { expect(deliveries(run.main).length).toBeGreaterThan(before) })
      return deliveries(run.main).at(-1)!.text
    }
    return { run, commit, finish }
  }

  it('says that a branch merges, and what its worktree still holds', async () => {
    const { run, commit, finish } = await finishing()
    const task = await create(run)
    await commit(task.checkout!.path, { 'a.txt': 'two\n' })
    await files(task.checkout!.path, { 'left.txt': 'x' })
    const text = await finish(task)
    expect(text).toContain(`Its changes are on branch ${task.id} (1 commit(s)), not in the project directory. Its worktree has 1 uncommitted path(s), which a merge would leave out. It would merge into main without conflicts.`)
  })

  it('names conflicts with the project and with the open branches of other tasks', async () => {
    const { run, commit, finish } = await finishing()
    const [first, second, stopped] = [await create(run, 'copy', 'First'), await create(run, 'copy', 'Second'), await create(run, 'copy', 'Stopped')]
    await commit(first.checkout!.path, { 'a.txt': 'first\n', 'b.txt': 'first\n' })
    await commit(second.checkout!.path, { 'a.txt': 'second\n' })
    await commit(stopped.checkout!.path, { 'a.txt': 'stopped\n' })
    run.ctx.superagent.stop(run.main, stopped.id)
    await commit(run.workspace, { 'b.txt': 'main\n' })
    const text = await finish(first)
    expect(text).toContain('Merging it into main would conflict in: b.txt.')
    expect(text).toContain(`Branch ${second.id} of task "Second" (working) conflicts with it in: a.txt.`)
    expect(text).not.toContain('Stopped')
  })

  it('names the branches that conflict after a direct task merged another', async () => {
    const { run, commit, finish } = await finishing()
    const [first, second, unrelated] = [await create(run), await create(run, 'copy', 'Second'), await create(run)]
    await commit(first.checkout!.path, { 'a.txt': 'first\n' })
    await commit(second.checkout!.path, { 'a.txt': 'second\n' })
    await commit(unrelated.checkout!.path, { 'b.txt': 'other\n' })
    const merging = await create(run, 'direct', 'Merge')
    await git(run.workspace, 'merge', '-q', first.id)
    expect((await finish(merging)).split('Checked with Git: ')[1]).toBe(`Branch ${second.id} of task "Second" (working) conflicts with main in: a.txt.`)
  })

  it('adds nothing for a direct task that leaves no conflict, a reading task, or a project without commits', async () => {
    const { run, finish } = await finishing()
    expect(await finish(await create(run, 'direct'))).not.toContain('Checked with Git')
    expect(await finish(await create(run, 'read'))).not.toContain('Checked with Git')
    const plain = await start({ checkouts: () => Promise.resolve() })
    const task = await create(plain)
    await call(plain.ctx, await agentOf(plain.ctx, task.sessionId), 'task_report', report('Changed.').args)
    await eventually(() => { expect(deliveries(plain.main)[0]?.text).toMatch(/Changed\.$/) })
  })

  it('admits that Git could not try the merge, and still names the branch when Git fails entirely', async () => {
    const { run, finish } = await finishing()
    const spawn = run.ctx.subprocess.spawn.bind(run.ctx.subprocess)
    const failing = new Set(['merge-tree'])
    const [task, other] = [await create(run), await create(run)]
    await git(other.checkout!.path, 'commit', '--allow-empty', '-m', 'empty')
    vi.spyOn(run.ctx.subprocess, 'spawn').mockImplementation(spec => spawn(
      spec.argv.some(part => failing.has(part)) ? { ...spec, argv: [spec.argv[0]!, 'no-such-command'] } : spec,
    ))
    expect(await finish(task)).toContain('Git could not tell whether it merges into main.')
    failing.add('--abbrev-ref')
    expect(await finish(other)).toContain(`Its changes are on branch ${other.id}, not in the project directory.`)
  })

  it('is part of the message about a worker that stopped without a report', async () => {
    const run = await start({ checkouts: repository({ 'a.txt': 'one\n' }) }, () => ({ text: 'Finished.' }))
    const task = await create(run)
    await eventually(() => { expect(deliveries(run.main)[0]?.text).toContain(`Its last message:\nFinished.\n\nChecked with Git: Its branch ${task.id} has no commits.`) })
  })
})

describe('a project without usable Git', () => {
  it('works in the project directory, one task at a time, and says why', async () => {
    let answer: Reply = { hang: true }
    const run = await start({ checkouts: () => Promise.resolve() }, request => (request.main || request.texts.at(-1)!.startsWith('{') ? { text: 'Done.' } : answer))
    const created = await call(run.ctx, run.main, 'task_create', { title: 'First', instructions: 'Do it.', files: 'copy' })
    expect(created.value).toMatchObject({ files: 'direct', no_copy_reason: 'Git finds no repository in the project directory' })
    const first = run.ctx.superagent.list(run.main)[0]!
    expect(await assignment(run, first.sessionId)).toContain('because you could not get a copy of your own: Git finds no repository')
    const refused = await call(run.ctx, run.main, 'task_create', { title: 'Second', instructions: 'Do it.' })
    expect(refused).toMatchObject({ isError: true, error: { info: { code: 'SUPERAGENT_DIRECTORY_BUSY' } } })

    // A finished task lets the next one start, and cannot be continued meanwhile.
    const worker = await agentOf(run.ctx, first.sessionId)
    answer = { tool: 'task_report', args: { state: 'ready', summary: 'Done.' } }
    await eventually(() => { expect(worker.status).toBe('running') })
    worker.cancel({ kind: 'user' })
    await eventually(() => { expect(run.ctx.superagent.list(run.main)[0]!.state).toBe('waiting') })
    say(worker, 'Go on.')
    await eventually(() => { expect(run.ctx.superagent.list(run.main)[0]!.state).toBe('ready') })
    answer = { hang: true }
    const second = await create(run)
    expect(second.files).toBe('direct')
    await expect(run.ctx.superagent.send(run.main, first.id, 'More.', new AbortController().signal)).rejects.toMatchObject({ code: 'SUPERAGENT_DIRECTORY_BUSY' })
    expect((await run.ctx.superagent.send(run.main, second.id, 'More.', new AbortController().signal)).state).toBe('working')
  })

  it('refuses a second task while the first is still being created', async () => {
    const run = await start({})
    const [first, second] = await Promise.allSettled([create(run), create(run)])
    expect(first).toMatchObject({ status: 'fulfilled', value: { checkoutRefusal: 'the Git worktree service is not available' } })
    expect(second).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('another new task is changing') as string } })
  })

  it('allows one direct task of a conversation outside every Workspace', async () => {
    const run = await start({ attach: false })
    await create(run, 'direct')
    await expect(create(run, 'direct')).rejects.toMatchObject({ code: 'SUPERAGENT_DIRECTORY_BUSY' })
  })

  it('lists a task recorded before files were assigned', async () => {
    const run = await start({})
    const { files: _files, checkoutRefusal: _refusal, ...older } = await create(run)
    vi.spyOn(run.ctx.superagent, 'list').mockReturnValue([older])
    expect((await call(run.ctx, run.main, 'task_list')).value).toMatchObject({ tasks: [expect.not.objectContaining({ files: 'direct' })] })
  })

  it('explains a repository without commits and a missing Git', async () => {
    const run = await start({ checkouts: async (workspace) => { await git(workspace, 'init') } })
    const task = await create(run)
    expect(task.checkoutRefusal).toBe('no Git commit contains the project directory yet')
    run.ctx.superagent.stop(run.main, task.id)
    vi.spyOn(run.ctx.subprocess, 'resolveExecutable').mockRejectedValueOnce(new Error('ENOENT'))
    expect((await create(run)).checkoutRefusal).toBe('Git finds no repository in the project directory')
  })
})
