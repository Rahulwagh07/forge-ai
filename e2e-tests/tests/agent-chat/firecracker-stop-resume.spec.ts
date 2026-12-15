import { test, expect } from '../../fixtures.ts'
import { PROMPT_PREFIX, README_HEADING } from '../../helpers/env.ts'
import { createSessionViaHome, expectForgeWaiting } from '../../helpers/ui.ts'

const README = '/workspace/repo/README.md'
const HOLD_TEXT = 'Waiting for the user to stop this attempt.'

test('Firecracker restores Agent edits in a fresh VM after the user stops and resumes', async ({
  page,
  worker,
  modelFixtures,
  runId,
}) => {
  test.skip(process.env.SANDBOX_PROVIDER !== 'firecracker', 'Requires the real Firecracker runner')
  const marker = `workspace-checkpoint-${runId}`
  const untracked = `/workspace/repo/.forge-e2e/${runId}/note.txt`
  const attempts: string[] = []
  const restored: string[] = []
  const reads = new Set<string>()
  const writes = new Set<string>()
  const main = page.getByRole('main')
  const model = await modelFixtures([
    {
      text: 'Creating the requested note.',
      tool: { name: 'writeFile', input: { path: untracked, content: marker } },
    },
    {
      text: 'Editing the existing README.',
      tool: {
        name: 'editFile',
        input: {
          path: README,
          oldString: README_HEADING,
          newString: `${README_HEADING} ${marker}`,
        },
      },
    },
    {
      text: HOLD_TEXT,
      afterTextDelayMs: 60_000,
      tool: { name: 'finishSession', input: { reason: 'Unexpected completion before stop.' } },
    },
    { text: 'Reading the saved note.', tool: { name: 'readFile', input: { path: untracked } } },
    { text: 'Reading the edited README.', tool: { name: 'readFile', input: { path: README } } },
    {
      text: 'Both files were restored.',
      tool: { name: 'finishSession', input: { reason: 'Read-back complete.' } },
    },
  ])
  await test.step('observe committed events and start the actual Firecracker worker', async () => {
    await page.exposeFunction(
      'observeCheckpointProgress',
      (event: {
        type: string
        sandboxId?: string
        result?: { toolName: string; input: { path?: string }; isError?: boolean; output?: string }
      }) => {
        if (
          event.type === 'sandbox_created' &&
          event.sandboxId &&
          !attempts.includes(event.sandboxId)
        )
          attempts.push(event.sandboxId)
        if (event.type === 'workspace_restored' && event.sandboxId) restored.push(event.sandboxId)
        const result = event.result
        const path = result?.input.path
        if (event.type !== 'tool_result' || !result || result.isError || !path) return
        if (['writeFile', 'editFile'].includes(result.toolName)) writes.add(path)
        if (result.toolName === 'readFile' && result.output?.includes(marker)) reads.add(path)
      },
    )
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options)
          if (/^\/api\/sessions\/[^/]+\/stream$/.test(new URL(url, location.href).pathname)) {
            this.addEventListener('committed', (event: MessageEvent<string>) => {
              const browser = window as Window & {
                observeCheckpointProgress?: (value: unknown) => void
              }
              browser.observeCheckpointProgress?.(JSON.parse(event.data))
            })
          }
        }
      }
    })
    await worker.start(model.url)
  })

  await test.step('create an Agent session and wait for the two checkpointed writes', async () => {
    await createSessionViaHome(page, {
      mode: 'AGENT',
      prompt: `${PROMPT_PREFIX} ${runId} Add a note and edit README.md.`,
    })
    await expect.poll(() => [...writes].sort()).toEqual([untracked, README].sort())
    await expect.poll(() => model.requests).toBe(3)
    await expect(main.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
    expect(attempts).toHaveLength(1)
  })

  await test.step('stop the active attempt and wait for the workspace to be saved', async () => {
    await main.getByRole('button', { name: 'Stop', exact: true }).click()
    await expectForgeWaiting(page, 'AGENT')
  })

  await test.step('inspect the checkpoint on a narrow screen after refresh', async () => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await expect(page.getByText(/Checkpoint saved/)).toBeVisible()
    await page.getByRole('button', { name: 'Workspace (2)' }).click()
    const dialog = page.getByRole('dialog', { name: 'Workspace' })
    await dialog.getByRole('tab', { name: /Changes/ }).click()
    await expect(dialog.getByText('README.md', { exact: true }).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 1440, height: 900 })
  })

  await test.step('resume the same session by sending a follow-up', async () => {
    await main.getByRole('textbox').fill('Read back both saved files.')
    await main.getByRole('button', { name: 'Send', exact: true }).click()
  })

  await test.step('verify the resumed guest is fresh and returns both changed files', async () => {
    await expect.poll(() => [...reads].sort()).toEqual([untracked, README].sort())
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).not.toBe(attempts[0])
    expect(restored).toContain(attempts[1])
    await expectForgeWaiting(page, 'AGENT')
  })
})
