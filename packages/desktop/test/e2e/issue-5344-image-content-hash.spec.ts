import type { ImageEditTool, Muya } from '@muyajs/core'
import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  clickMenuById,
  enterSourceMode,
  exitSourceMode,
  getMarkdownContent,
  launchWithMarkdown,
  placeCaretInEditor,
  setSourceMarkdown
} from './helpers'

// A copied image is named after a hash of its bytes, so re-inserting a source
// path whose file has since changed must produce a second asset instead of
// overwriting the first one that other documents may still reference.

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
// Decoders ignore bytes after IEND, so this is still a valid PNG with a
// different hash.
const CHANGED_PNG = Buffer.concat([PNG, Buffer.from('changed')])

const srcInput = '.mu-image-selector input.src'
const COPIED_IMAGE_LINK = /!\[\]\((assets\/[0-9a-f]{40}\.png)\)/

const openImageInput = async(page: Page, app: ElectronApplication, imagePath: string) => {
  await placeCaretInEditor(page)
  await clickMenuById(app, 'imageMenuItem')
  await page.waitForSelector(srcInput, { state: 'visible', timeout: 5000 })
  await page.fill(srcInput, imagePath)
}

const insertImageFromPath = async(page: Page, app: ElectronApplication, imagePath: string): Promise<string> => {
  await openImageInput(page, app, imagePath)
  await page.press(srcInput, 'Enter')
  let link = ''
  await expect
    .poll(
      async() => {
        link = (await getMarkdownContent(page, app)).match(COPIED_IMAGE_LINK)?.[1] ?? ''
        return link
      },
      { timeout: 10000 }
    )
    .not.toBe('')
  return link
}

test.describe('Copy image to the relative assets folder', () => {
  let app: ElectronApplication
  let page: Page
  let docDir: string
  let sourceDir: string

  test.beforeEach(async() => {
    const launched = await launchWithMarkdown('first\n')
    app = launched.app
    page = launched.page
    docDir = path.dirname(launched.filePath)
    sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marktext-e2e-image-src-'))
    await page.evaluate((payload) => {
      window.electron.ipcRenderer.send('mt::set-user-preference', payload)
    }, { imageInsertAction: 'folder', imagePreferRelativeDirectory: true })
    await page.waitForTimeout(500)
  })

  test.afterEach(async() => {
    if (app) await app.close()
    fs.rmSync(sourceDir, { recursive: true, force: true })
  })

  for (const controlled of [false, true]) {
    test(controlled ? 'diagnostic: source handoff after the second copy resolves' : 'keeps the earlier asset when the same source path is re-inserted with new content', async() => {
      const source = path.join(sourceDir, 'shot.png')
      fs.writeFileSync(source, PNG)
      let firstLink: string
      if (controlled) {
        await openImageInput(page, app, source)
        await page.press(srcInput, 'Enter')
        firstLink = 'assets/' + createHash('sha1').update(PNG).digest('hex') + '.png'
        await expect.poll(() => page.evaluate(() => {
          const content = document.querySelector('.editor-component .mu-content') as HTMLElement & {
            __MUYA_BLOCK__: { muya: Muya }
          }
          return content.__MUYA_BLOCK__.muya.getMarkdown()
        })).toContain(firstLink)
      } else {
        firstLink = await insertImageFromPath(page, app, source)
      }
      expect(fs.readFileSync(path.join(docDir, firstLink))).toEqual(PNG)

      fs.writeFileSync(source, CHANGED_PNG)
      await setSourceMarkdown(page, app, 'second\n')
      const changedLink = 'assets/' + createHash('sha1').update(CHANGED_PNG).digest('hex') + '.png'
      await page.evaluate(() => {
        const content = document.querySelector('.editor-component .mu-content') as HTMLElement & {
          __MUYA_BLOCK__: { muya: Muya }
        }
        const engine = content.__MUYA_BLOCK__.muya
        const probe = { engine, trace: [] as Array<{ event: string; markdown: string; source: boolean }>, result: '', release: () => {} }
        const record = (event: string) => {
          const source = Boolean(document.querySelector('.source-code .CodeMirror'))
          probe.trace.push({ event, markdown: engine.getMarkdown(), source })
        }
        engine.on('json-change', () => record('json-change'))
        const replace = engine.replaceContent.bind(engine)
        engine.replaceContent = (...args) => {
          record('before source handoff')
          const result = replace(...args)
          record('after source handoff')
          return result
        }
        Object.assign(window, { imageRaceProbe: probe })
      })
      type ProbeWindow = Window & {
        imageRaceProbe: { engine: Muya; trace: unknown[]; result: string; release: () => void }
      }
      try {
        if (controlled) {
          await openImageInput(page, app, source)
          await page.evaluate(() => {
            const probe = (window as ProbeWindow).imageRaceProbe
            const tool = Array.from(probe.engine.ui.shownFloat).find(entry => entry.container?.querySelector('input.src')) as ImageEditTool
            const original = tool.options.imageAction!
            tool.options.imageAction = async state => {
              const result = await original(state)
              await new Promise<void>(release => {
                probe.release = release
                probe.result = result
              })
              return result
            }
          })
          await page.press(srcInput, 'Enter')
          await expect.poll(() => page.evaluate(() => (window as ProbeWindow).imageRaceProbe.result)).toBe(changedLink)
          expect(fs.readFileSync(path.join(docDir, changedLink))).toEqual(CHANGED_PNG)
          await enterSourceMode(page, app)
          expect(await getMarkdownContent(page, app)).toContain('loading-')
          await page.evaluate(() => (window as ProbeWindow).imageRaceProbe.release())
          await expect.poll(() => page.evaluate(() => (window as ProbeWindow).imageRaceProbe.engine.getMarkdown())).toContain(changedLink)
          await exitSourceMode(page, app)
          expect(await page.evaluate(() => (window as ProbeWindow).imageRaceProbe.engine.getMarkdown())).not.toContain(changedLink)
        } else {
          const secondLink = await insertImageFromPath(page, app, source)
          expect(secondLink).toBe(changedLink)
          expect(secondLink).not.toBe(firstLink)
          expect(fs.readFileSync(path.join(docDir, secondLink))).toEqual(CHANGED_PNG)
        }
        expect(fs.readFileSync(path.join(docDir, firstLink))).toEqual(PNG)
      } finally {
        const trace = await page.evaluate(() => (window as ProbeWindow).imageRaceProbe.trace)
        console.log('IMAGE_RACE_PROBE ' + JSON.stringify({ controlled, firstLink, changedLink,
          changedBytesOnDisk: fs.existsSync(path.join(docDir, changedLink)) && fs.readFileSync(path.join(docDir, changedLink)).equals(CHANGED_PNG),
          trace }))
      }
    })
  }
})
