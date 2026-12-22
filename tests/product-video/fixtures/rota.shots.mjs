// Captures the sample app's states for the templates. From the repository root:
//   bun .claude/skills/product-video/video.ts walk tests/product-video/fixtures/rota.shots.mjs --headless
// then copy the .html and .json files, fonts.css and files/ from assets/ui/ into templates/ui/.
import { join } from 'node:path'

export default async ({ page, shot }) => {
	await page.setViewportSize({ width: 1280, height: 720 })
	await page.goto(`file://${join(import.meta.dirname, 'rota.html')}`)
	await shot('week')
	await page.click('#friday')
	await shot('choose')
	await page.click('[data-to=Elif]')
	await shot('done')
}
