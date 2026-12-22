import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hideOverlays, loadShots, shooter, type ShotInfo } from '../../.claude/skills/product-video/shot.ts'
import { launchBrowser } from '../../.claude/skills/product-video/video.ts'

/** Things interfaces do that a naive copy gets wrong, one per block. */
const PAGE = `<!doctype html><html><head><style>
* { box-sizing: border-box; margin: 0 } body { font: 16px/1.4 sans-serif; background: #f4f1ea; color: #222; padding: 30px; width: 900px }
.row { display: flex; gap: 16px; align-items: center; margin-bottom: 18px }
.cut { width: 160px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; background: #fff; padding: 8px }
.mark::before { content: '✓'; display: inline-block; width: 22px; height: 22px; border-radius: 50%; background: #1a7; color: #fff; text-align: center; margin-right: 8px }
.turn { width: 60px; height: 60px; background: #d33; transform: rotate(20deg) scale(1.1); border-radius: 12px }
.shine { font-size: 40px; font-weight: 700; background: linear-gradient(90deg, #06c, #c06); -webkit-background-clip: text; background-clip: text; color: transparent }
.scroll { width: 200px; height: 60px; overflow: auto; background: #fff; border: 1px solid #ccc } .zoom { zoom: 1.5 }
.over { position: relative } .over i { position: absolute; right: -6px; top: -6px; width: 14px; height: 14px; border-radius: 50%; background: #e33 }
#card { width: 260px; padding: 20px; border-radius: 24px; background: #fff; box-shadow: 0 8px 30px rgba(0,0,0,.2) }
dialog { border: 0; border-radius: 18px; padding: 24px; margin: 300px auto } dialog::backdrop { background: rgba(0,0,0,.4) }
</style></head><body>
<div class="row"><div class="cut" data-testid="cut">A line that is far too long for its box</div><p class="mark">Done, with a mark</p><div class="turn"></div></div>
<div class="row"><p class="shine">Painted words</p><label>Name <input value="Ines" placeholder="Who"></label><input placeholder="Search" id="search"><input type="checkbox" checked></div>
<div class="row"><div class="scroll"><p>One</p><p>Two</p><p>Three, below the fold</p></div><p class="zoom">Zoomed <b>text</b></p><button class="over" id="send">Send<i></i></button></div>
<p style="width:300px;margin-bottom:18px">A paragraph with <a href="#">a link that wraps over the end</a> of a line, and then goes on for one more.</p>
<details><summary>Closed</summary><p>Hidden inside</p></details>
<div id="card"><h2>Card</h2><p>On its own ground</p></div>
<nextjs-portal style="position:fixed;left:0;bottom:0;background:red;width:90px;height:40px">dev</nextjs-portal>
<dialog id="ask"><h2>Really?</h2><button>Yes</button></dialog>
</body></html>`

describe.skipIf(!Bun.which('ffmpeg'))('shot', () => {
	let dir: string
	let browser: Awaited<ReturnType<typeof launchBrowser>>
	const info = async (name: string): Promise<ShotInfo> => JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'))
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'pv-shot-'))
		browser = await launchBrowser()
		const context = await browser.newContext({ viewport: { width: 960, height: 800 }, deviceScaleFactor: 2 })
		await hideOverlays(context)
		const page = await context.newPage()
		await writeFile(join(dir, 'page.html'), PAGE)
		await page.goto(`file://${join(dir, 'page.html')}`)
		const shot = shooter(page, dir, async (viewport, deviceScaleFactor) => (await browser.newContext({ viewport, deviceScaleFactor })).newPage())
		await shot('whole')
		await shot('card', { of: '#card' })
		await shot('near', { around: '#card', pad: 10 })
		await page.evaluate(() => (document.getElementById('ask') as HTMLDialogElement).showModal())
		await shot('asked')
		// A page of another origin inside this one: a browser lets nobody read it.
		await page.setContent('<body style="margin:0"><h1>Map</h1><iframe sandbox style="border:0;width:960px;height:600px" srcdoc="<body style=background:#0a6>Roads</body>"></iframe></body>')
		await shot('embedded')
	}, 60_000)
	afterAll(async () => {
		await browser.close()
		await rm(dir, { recursive: true, force: true })
	})

	test('copies a page so closely that the film can use it', async () => {
		const { same, use, width, height } = await info('whole')
		expect(same).toBeGreaterThan(0.995)
		expect(use).toBe('copy')
		expect([width, height]).toEqual([960, 800])
	})

	test('keeps what can be pointed at, and leaves out what nobody sees', async () => {
		const html = await readFile(join(dir, 'whole.html'), 'utf8')
		expect(html).toContain('data-testid="cut"')
		expect(html).toContain('data-tag="button"')
		expect(html).toContain('id="send"')
		expect(html).not.toContain('Hidden inside')
		expect(html).not.toContain('Really?')
		// The developer badge of a local app is not part of the product.
		expect(html).not.toContain('>dev<')
	})

	test('cuts one element out with clear corners, or takes the area around it', async () => {
		const card = await info('card')
		expect([card.width, card.use]).toEqual([260, 'copy'])
		const corner = new Uint8Array(await $`ffmpeg -v error -i ${join(dir, 'card.png')} -vf crop=2:2:0:0,format=rgba -f rawvideo -`.arrayBuffer())
		// Only the end of its own soft shadow reaches the corner.
		expect(corner[3]).toBeLessThan(20)
		expect((await info('near')).width).toBe(280)
	})

	test('copies an open dialog with the veil behind it', async () => {
		const asked = await info('asked')
		expect(asked.same).toBeGreaterThan(0.99)
		expect(await readFile(join(dir, 'asked.html'), 'utf8')).toContain('data-tag="backdrop"')
	})

	test('films the picture when part of the page cannot be copied, and says which part', async () => {
		const { same, use, notes } = await info('embedded')
		expect(same).toBeLessThan(0.5)
		expect(use).toBe('picture')
		expect(notes.join()).toContain('embedded page from another site')
	})

	test('hands a composition its shots, and names one that was never taken', async () => {
		const { shots } = await loadShots('<div data-ui="card"></div>', dir)
		expect(shots.card.width).toBe(260)
		expect(loadShots('<div data-ui="ui/gone"></div>', dir)).rejects.toThrow('shot("gone")')
	})
})
