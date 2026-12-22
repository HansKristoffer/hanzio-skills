// Runs inside the product's page. Copies what a region of it shows into plain elements, each at
// the place and size it has on screen, so a film can zoom, highlight and move the real interface
// as sharp vectors instead of a screenshot. Nothing in the copy is laid out again: every box and
// every line of text is pinned to where the browser drew it. `shot.ts` calls it and compares the
// result with a screenshot.

/**
 * `region` is `{ x, y, width, height }` in CSS pixels of the viewport. With `only`, a selector's
 * element, everything around that element is left out, so its corners stay clear.
 * Returns `{ html, css, urls, notes }`; `urls` are the images the copy points at.
 */
export async function copyRegion({ region, only }) {
	const BOX = [
		'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat', 'background-origin', 'background-clip',
		'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
		'box-shadow', 'opacity', 'filter', 'backdrop-filter', 'mix-blend-mode', 'isolation', 'clip-path',
		'mask-image', 'mask-size', 'mask-position', 'mask-repeat', 'mask-composite', 'outline-width', 'outline-style', 'outline-color', 'outline-offset'
	]
	const TEXT = [
		'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'letter-spacing', 'word-spacing', 'text-transform', 'text-shadow',
		'font-variant-numeric', 'font-variant-caps', 'font-variant-ligatures', 'font-feature-settings', 'font-variation-settings', 'font-optical-sizing', 'font-kerning',
		'-webkit-text-stroke-width', '-webkit-text-stroke-color', '-webkit-text-fill-color', '-webkit-font-smoothing', 'direction'
	]
	const PAINT = [
		'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
		'opacity', 'stop-color', 'stop-opacity', 'clip-rule', 'color', 'display', 'visibility', 'transform', 'transform-origin', 'transform-box', 'font-family', 'font-size', 'font-weight', 'text-anchor'
	]
	const CONTROLS = new Set(['input', 'textarea', 'select', 'progress', 'meter'])
	const REPLACED = new Set(['img', 'svg', 'canvas', 'video', 'iframe', 'picture', ...CONTROLS])
	const KEPT = /^(id|role|name|type|title|alt|for|href|aria-(label|selected|checked|expanded|current|pressed)|data-(?!v-|pv-|react|radix|headless|framer|astro|svelte|styled|emotion|n-head|cy-root).*)$/

	const rules = new Map()
	const urls = new Set()
	const notes = new Set()
	const restore = []
	const pseudos = []
	let alone = null
	const round = (value) => Math.round(value * 100) / 100

	// Values every element starts from, read off an untouched one, so the copy names only what differs.
	const blank = document.createElement('iframe')
	Object.assign(blank.style, { position: 'fixed', width: '10px', height: '10px', left: '-99px', visibility: 'hidden' })
	document.documentElement.append(blank)
	const plain = blank.contentDocument.body.appendChild(blank.contentDocument.createElement('div'))
	const base = blank.contentWindow.getComputedStyle(plain)
	const initial = Object.fromEntries([...BOX, ...TEXT, ...PAINT].map((prop) => [prop, base.getPropertyValue(prop)]))
	blank.remove()

	const quiet = document.createElement('style')
	quiet.textContent = '*,*::before,*::after{transition:none!important;caret-color:transparent!important}[data-pv-before]::before,[data-pv-after]::after{content:none!important}'
	document.head.append(quiet)
	restore.push(() => quiet.remove())

	const className = (css, extra = '') => {
		const key = `${css}|${extra}`
		if (!rules.has(key)) rules.set(key, { name: `pv${rules.size}`, css, extra })
		return rules.get(key).name
	}
	const collect = (css) => {
		for (const [, url] of css.matchAll(/url\("([^"]+)"\)/g)) if (!/^(data:|#)/.test(url)) urls.add(url)
		return css
	}
	const styles = (cs, props) => {
		let css = ''
		for (const prop of props) {
			const value = cs.getPropertyValue(prop)
			if (value && value !== initial[prop]) css += `${prop}:${value};`
		}
		return css
	}
	/** Text styles, without the fill and stroke colours when they only repeat the text's own. */
	const textCss = (cs) => {
		const css = styles(cs, TEXT)
		return cs.webkitTextFillColor === cs.color ? css.replace(/-webkit-text-(fill|stroke)-color:[^;]+;/g, '') : css
	}
	const borders = (cs) => {
		let css = ''
		for (const side of ['top', 'right', 'bottom', 'left']) {
			const width = cs.getPropertyValue(`border-${side}-width`)
			const style = cs.getPropertyValue(`border-${side}-style`)
			if (style !== 'none' && style !== 'hidden' && width !== '0px') css += `border-${side}:${width} ${style} ${cs.getPropertyValue(`border-${side}-color`)};`
		}
		return css
	}
	const boxCss = (cs) => {
		let css = styles(cs, BOX) + borders(cs)
		if (cs.outlineStyle === 'none') css = css.replace(/outline-[a-z]+:[^;]+;/g, '')
		if (cs.backgroundImage === 'none') css = css.replace(/background-(size|position|repeat|origin|clip):[^;]+;/g, '')
		if (cs.maskImage === 'none') css = css.replace(/mask-(size|position|repeat|composite):[^;]+;/g, '')
		return collect(css)
	}
	const attributes = (el) => {
		const kept = el.localName === 'div' || el.localName === 'span' ? {} : { 'data-tag': el.localName }
		for (const { name, value } of el.attributes) if (KEPT.test(name) && value.length < 120) kept[name] = value
		if (el.localName === 'dialog') kept.role ??= 'dialog'
		if (typeof el.className === 'string' && el.className.length < 400) kept.class = el.className
		return kept
	}
	const inside = (rect, ctx) => {
		const x = rect.left + ctx.dx
		const y = rect.top + ctx.dy
		return x < region.x + region.width && x + rect.width > region.x && y < region.y + region.height && y + rect.height > region.y
	}

	/** A box of the copy, at client coordinates; children are placed against it when written out. */
	const box = (rect, ctx, more = {}) => ({ x: rect.left + ctx.dx, y: rect.top + ctx.dy, width: rect.width, height: rect.height, children: [], css: '', attrs: {}, tag: 'div', zoom: ctx.zoom ?? 1, ...more })

	const svgMarkup = (svg) => {
		const clone = svg.cloneNode(true)
		const from = [svg, ...svg.querySelectorAll('*')]
		const to = [clone, ...clone.querySelectorAll('*')]
		for (const [index, node] of from.entries()) {
			const css = styles(getComputedStyle(node), PAINT)
			if (css) to[index].setAttribute('style', index ? css : css.replace(/(transform|transform-origin|transform-box|display|opacity):[^;]+;/g, ''))
			for (const { name } of [...to[index].attributes]) if (/^on|^class$/.test(name)) to[index].removeAttribute(name)
		}
		for (const use of clone.querySelectorAll('use')) {
			const id = (use.getAttribute('href') ?? use.getAttribute('xlink:href') ?? '').replace(/^#/, '')
			const source = id && document.getElementById(id)
			if (!source) {
				notes.add(`an icon points at ${id || 'nothing'}, which is outside the page`)
				continue
			}
			const inner = document.createElementNS('http://www.w3.org/2000/svg', source.localName === 'symbol' ? 'svg' : 'g')
			if (source.localName === 'symbol') {
				for (const name of ['viewBox', 'preserveAspectRatio']) if (source.hasAttribute(name)) inner.setAttribute(name, source.getAttribute(name))
				for (const name of ['x', 'y', 'width', 'height']) if (use.hasAttribute(name)) inner.setAttribute(name, use.getAttribute(name))
				inner.append(...[...source.childNodes].map((node) => node.cloneNode(true)))
			} else {
				inner.setAttribute('transform', `translate(${use.getAttribute('x') ?? 0} ${use.getAttribute('y') ?? 0})`)
				inner.append(source.cloneNode(true))
			}
			inner.setAttribute('style', use.getAttribute('style') ?? '')
			use.replaceWith(inner)
		}
		// Gradients and clips may live in another svg of the page.
		for (const [, id] of clone.outerHTML.matchAll(/url\((?:&quot;|")?#([^")&]+)/g)) {
			const source = document.getElementById(id)
			if (source && !clone.querySelector(`[id="${CSS.escape(id)}"]`)) clone.prepend(source.cloneNode(true))
		}
		return clone
	}

	/** Lines of a text node as the browser broke them: `[{ text, rect }]`. */
	const lines = (node, cs) => {
		const raw = node.data
		if (!raw.trim() && !/pre|break-spaces/.test(cs.whiteSpace)) return []
		const range = document.createRange()
		const measure = (from, to) => {
			range.setStart(node, from)
			range.setEnd(node, to)
			return range.getBoundingClientRect()
		}
		range.selectNodeContents(node)
		const keep = /pre|break-spaces/.test(cs.whiteSpace)
		const tidy = (text) => (keep ? text.replace(/\n$/, '') : text.replace(/[\t\n\r ]+/g, ' ').trim())
		const first = raw.search(/\S/)
		const last = raw.trimEnd().length
		if (first < 0) return []
		const whole = [...range.getClientRects()].filter((rect) => rect.width > 0)
		const tops = new Set(whole.map((rect) => Math.round(rect.top)))
		if (tops.size <= 1) {
			const rect = keep ? range.getBoundingClientRect() : measure(first, last)
			return rect.width ? [{ text: tidy(raw), rect }] : []
		}
		// Word by word, and letter by letter where one word breaks across lines.
		const out = []
		let start = -1
		let top = 0
		const close = (end) => {
			const text = tidy(raw.slice(start, end))
			if (text) out.push({ text, rect: measure(start, start + raw.slice(start, end).trimEnd().length) })
		}
		for (let at = keep ? 0 : first; at < last; at++) {
			if (/\s/.test(raw[at])) continue
			const rect = measure(at, at + 1)
			if (!rect.width && !rect.height) continue
			if (start < 0) [start, top] = [at, rect.top]
			else if (rect.top > top + rect.height * 0.5) {
				close(at)
				;[start, top] = [at, rect.top]
			}
		}
		if (start >= 0) close(last)
		return out
	}

	const text = (node, into, ctx) => {
		const parent = node.parentElement ?? node.parentNode.host
		const cs = getComputedStyle(parent)
		if (cs.visibility !== 'visible' || Number.parseFloat(cs.fontSize) === 0) return
		let css = textCss(cs)
		if (ctx.decoration) css += `text-decoration:${ctx.decoration};text-underline-offset:${cs.textUnderlineOffset};`
		const found = lines(node, cs)
		for (const [index, line] of found.entries()) {
			if (!inside(line.rect, ctx)) continue
			const item = box(line.rect, ctx, { tag: 'span', text: line.text, css })
			// A cut-off line keeps its ellipsis: the element that cuts it gives the width.
			const cut = ctx.ellipsis
			const over = cut && item.x + item.width > cut.right + 0.5
			if (over || (ctx.clamp && index === found.length - 1 && item.y + item.height > ctx.clamp.bottom + 1)) item.ellipsis = Math.max(0, (cut ?? ctx.clamp).right - item.x)
			// Text painted by its element's gradient takes the same slice of it.
			if (ctx.gradient) {
				const { image, rect } = ctx.gradient
				item.css += collect(`background-image:${image};background-size:${round(rect.width)}px ${round(rect.height)}px;background-position:${round(rect.left - line.rect.left)}px ${round(rect.top - line.rect.top)}px;-webkit-background-clip:text;background-clip:text;`)
			}
			into.children.push(item)
		}
	}

	const control = (el, cs, rect, into, ctx) => {
		const tag = el.localName
		const item = box(rect, ctx, { tag, attrs: attributes(el) })
		item.css = boxCss(cs) + textCss(cs) + `padding:${cs.padding};text-align:${cs.textAlign};line-height:${cs.lineHeight};appearance:${cs.appearance};accent-color:${cs.accentColor};resize:none;`
		if (tag === 'textarea') item.text = el.value
		else if (tag === 'select') item.markup = `<option selected>${escape(el.selectedOptions[0]?.textContent.trim() ?? '')}</option>`
		else item.attrs.value = el.value ?? ''
		if (el.checked) item.attrs.checked = ''
		if (el.max) item.attrs.max = el.max
		if (el.placeholder) {
			item.attrs.placeholder = el.placeholder
			const hint = getComputedStyle(el, '::placeholder')
			item.extra = `color:${hint.color};opacity:${hint.opacity};`
		}
		into.children.push(item)
	}

	const replaced = async (el, cs, rect, into, ctx) => {
		const tag = el.localName
		if (CONTROLS.has(tag)) return control(el, cs, rect, into, ctx)
		const item = box(rect, ctx, { attrs: attributes(el), css: boxCss(cs) })
		const fit = `object-fit:${cs.objectFit};object-position:${cs.objectPosition};padding:${cs.padding};`
		if (tag === 'svg') {
			const clone = svgMarkup(el)
			clone.setAttribute('width', round(rect.width))
			clone.setAttribute('height', round(rect.height))
			clone.style.display = 'block'
			// Padding and borders belong to the box around it.
			item.markup = clone.outerHTML
		} else if (tag === 'img') {
			Object.assign(item, { tag: 'img', css: item.css + fit })
			let src = el.currentSrc || el.src
			if (src.startsWith('blob:')) src = await toData(await fetch(src).then((response) => response.blob()))
			if (src && !src.startsWith('data:')) urls.add(src)
			item.attrs.src = src
			delete item.attrs.href
		} else if (tag === 'canvas' || tag === 'video') {
			if (tag === 'video' && el.readyState < 2) {
				// Not started yet: what shows is its poster.
				if (!el.poster) return
				urls.add(el.poster)
				Object.assign(item, { tag: 'img', css: item.css + fit })
				item.attrs.src = el.poster
				into.children.push(item)
				return
			}
			try {
				let source = el
				if (tag === 'video') {
					source = Object.assign(document.createElement('canvas'), { width: el.videoWidth, height: el.videoHeight })
					source.getContext('2d').drawImage(el, 0, 0)
				}
				Object.assign(item, { tag: 'img', css: item.css + fit })
				item.attrs.src = source.toDataURL('image/png')
			} catch {
				notes.add(`a <${tag}> from another site cannot be copied`)
				return
			}
		} else if (tag === 'iframe') {
			const inner = el.contentDocument
			if (!inner?.body) {
				notes.add('an embedded page from another site cannot be copied')
				return
			}
			item.css += 'overflow:hidden;'
			const left = rect.left + Number.parseFloat(cs.borderLeftWidth) + Number.parseFloat(cs.paddingLeft)
			const top = rect.top + Number.parseFloat(cs.borderTopWidth) + Number.parseFloat(cs.paddingTop)
			await visit(inner.body, item, { ...ctx, dx: ctx.dx + left, dy: ctx.dy + top, clip: item })
		}
		into.children.push(item)
	}
	const toData = (blob) =>
		new Promise((resolve) => {
			const reader = new FileReader()
			reader.onload = () => resolve(reader.result)
			reader.readAsDataURL(blob)
		})

	const inner = async (el, into, ctx) => {
		if (el.shadowRoot) return each(el.shadowRoot.childNodes, into, ctx)
		if (el.localName === 'slot') {
			const given = el.assignedNodes({ flatten: true })
			return each(given.length ? given : el.childNodes, into, ctx)
		}
		return each(el.childNodes, into, ctx)
	}
	const each = async (nodes, into, ctx) => {
		for (const node of [...nodes]) {
			if (node.nodeType === 3) text(node, into, ctx)
			else if (node.nodeType === 1) await visit(node, into, ctx)
		}
	}

	async function visit(el, into, ctx) {
		if (['script', 'style', 'template', 'noscript', 'link', 'meta', 'br', 'wbr', 'title', 'head'].includes(el.localName)) return
		const cs = getComputedStyle(el)
		if (cs.display === 'none' || Number(cs.opacity) === 0) return
		if (cs.display === 'contents' || el.localName === 'slot') return inner(el, into, ctx)
		// Not drawn although it has a box, such as what a closed <details> holds.
		if (!el.checkVisibility({ contentVisibilityAuto: true })) return

		// A turned or scaled element is copied as it was before the transform, then transformed again.
		let moved = ''
		const matrix = cs.transform === 'none' ? null : new DOMMatrix(cs.transform)
		if ((matrix && (!matrix.is2D || matrix.a !== 1 || matrix.b || matrix.c || matrix.d !== 1)) || (cs.scale !== 'none' && cs.scale !== '1') || (cs.rotate !== 'none' && cs.rotate !== '0deg')) {
			moved = `transform:${cs.transform};transform-origin:${cs.transformOrigin};${cs.scale !== 'none' ? `scale:${cs.scale};` : ''}${cs.rotate !== 'none' ? `rotate:${cs.rotate};` : ''}`
			for (const prop of ['transform', 'scale', 'rotate']) {
				const [value, priority] = [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]
				el.style.setProperty(prop, 'none', 'important')
				restore.push(() => (value ? el.style.setProperty(prop, value, priority) : el.style.removeProperty(prop)))
			}
		}

		const rect = el.getBoundingClientRect()
		const clips = /hidden|clip|auto|scroll/.test(cs.overflowX + cs.overflowY)
		if (clips && (rect.width < 2 || rect.height < 2 || !inside(rect, ctx))) return
		const shown = cs.visibility === 'visible'
		const flat = cs.display === 'inline' && !REPLACED.has(el.localName)
		if (REPLACED.has(el.localName) && el.localName !== 'picture') {
			const count = into.children.length
			if (shown && rect.width && rect.height && inside(rect, ctx)) await replaced(el, cs, rect, into, { ...ctx })
			if (moved && into.children.length > count) into.children.at(-1).css += moved
			return
		}

		ctx = { ...ctx, zoom: el.currentCSSZoom ?? 1 }
		const decoration = cs.textDecorationLine !== 'none' ? `${cs.textDecorationLine} ${cs.textDecorationStyle} ${cs.textDecorationColor} ${cs.textDecorationThickness}` : ctx.decoration
		const next = { ...ctx, decoration }
		// An inline element over several lines has no box of its own: its background goes in pieces.
		if (flat && el.getClientRects().length !== 1) {
			const css = shown ? boxCss(cs) : ''
			if (css) for (const piece of el.getClientRects()) if (piece.width && inside(piece, ctx)) into.children.push(box(piece, ctx, { css }))
			later(el, into, next)
			return inner(el, into, next)
		}

		const item = box(rect, ctx, { attrs: attributes(el), css: moved, borderLeft: Number.parseFloat(cs.borderLeftWidth) || 0, borderTop: Number.parseFloat(cs.borderTopWidth) || 0 })
		if (shown) item.css += boxCss(cs)
		if (clips) item.css += 'overflow:hidden;'
		const painted = /url|gradient/.test(cs.backgroundImage)
		if (painted && (cs.backgroundClip === 'text' || cs.webkitBackgroundClip === 'text')) {
			next.gradient = { image: cs.backgroundImage, rect }
			item.css = item.css.replace(/background-[a-z]+:[^;]+;/g, '')
		}
		const z = Number(cs.zIndex)
		if (Number.isFinite(z) && cs.zIndex !== 'auto') item.css += `z-index:${z};`
		// Positioned elements paint over the plain ones beside them, whatever their order.
		item.over = cs.position !== 'static' || Number(cs.opacity) < 1 || cs.transform !== 'none' || cs.filter !== 'none'
		if (cs.display === 'list-item' && cs.listStyleType !== 'none' && cs.listStylePosition === 'outside') {
			item.css += `display:list-item;list-style:${cs.listStyle};line-height:${cs.lineHeight};padding-top:${cs.paddingTop};${textCss(cs)}`
		}
		if (clips) {
			next.clip = item
			const edge = { right: rect.right + ctx.dx - (Number.parseFloat(cs.paddingRight) || 0) - (Number.parseFloat(cs.borderRightWidth) || 0), bottom: rect.bottom + ctx.dy }
			next.ellipsis = cs.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth ? edge : ctx.ellipsis
			next.clamp = cs.webkitLineClamp !== 'none' && el.scrollHeight > el.clientHeight + 1 ? edge : null
		}

		// What is positioned against something further out is not cut by the boxes between.
		let home = into
		// A modal or an open popover is drawn over the whole page, on a veil of its own.
		if (el.matches(':modal, :popover-open')) {
			home = ctx.root
			item.over = true
			item.css += 'z-index:2147483000;'
			const veil = getComputedStyle(el, '::backdrop')
			const css = boxCss(veil)
			if (css && el !== alone) ctx.root.children.push({ ...box({ left: 0, top: 0, width: innerWidth, height: innerHeight }, { dx: 0, dy: 0 }, { css: `${css}z-index:2147483000;`, attrs: { 'data-tag': 'backdrop' } }), over: true })
		} else if (cs.position === 'fixed') home = ctx.root
		else if (cs.position === 'absolute' && ctx.clip && el.offsetParent && !ctx.clipEl?.contains(el.offsetParent)) home = ctx.root
		home.children.push(item)
		later(el, item, next)
		await inner(el, item, { ...next, clipEl: clips ? el : ctx.clipEl })
	}

	/** Remembers an element's ::before and ::after, measured last: standing in for them moves the page. */
	const later = (el, into, ctx) => {
		for (const which of ['before', 'after']) {
			const cs = getComputedStyle(el, `::${which}`)
			if (cs.content !== 'none' && cs.content !== 'normal' && cs.display !== 'none' && Number(cs.opacity) > 0) pseudos.push({ el, which, into, ctx })
		}
	}
	const standIn = async ({ el, which, into, ctx }) => {
		const cs = getComputedStyle(el, `::${which}`)
		const span = document.createElement('span')
		// `hidden` keeps "every child but the first" rules from counting it.
		span.setAttribute('hidden', '')
		span.style.cssText = [...cs].map((prop) => `${prop}:${cs.getPropertyValue(prop)}!important`).join(';')
		const picture = cs.content.match(/^url\("([^"]+)"\)/)?.[1]
		if (picture) span.append(Object.assign(new Image(), { src: picture }))
		else span.textContent = [...cs.content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, value]) => value.replace(/\\(.)/g, '$1')).join('')
		el.setAttribute(`data-pv-${which}`, '')
		if (which === 'before') el.prepend(span)
		else el.append(span)
		const own = { children: [] }
		await visit(span, own, ctx)
		for (const item of own.children) delete item.attrs.hidden
		if (which === 'before') into.children.unshift(...own.children)
		else into.children.push(...own.children)
		span.remove()
		el.removeAttribute(`data-pv-${which}`)
	}

	const escape = (value) => String(value).replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
	const write = (item, parent) => {
		// Styles read off a zoomed element are unzoomed, while its place on screen is not.
		const zoom = item.zoom ?? 1
		const px = (value) => `${round(value / zoom)}px`
		let place = `left:${px(item.x - parent.x - (parent.borderLeft ?? 0) * (parent.zoom ?? 1))};top:${px(item.y - parent.y - (parent.borderTop ?? 0) * (parent.zoom ?? 1))};`
		if (item.tag !== 'span') place += `width:${px(item.width)};height:${px(item.height)}`
		else place += `line-height:${px(item.height)}${item.ellipsis === undefined ? '' : `;width:${px(item.ellipsis)};overflow:hidden;text-overflow:ellipsis`}`
		const relative = round(zoom / (parent.zoom ?? 1))
		if (relative !== 1) place += `;zoom:${relative}`
		const names = [item.attrs.class, className(item.css, item.extra)].filter(Boolean).join(' ')
		const attrs = Object.entries(item.attrs).filter(([name]) => name !== 'class' && name !== 'style')
		const open = `<${item.tag} class="${escape(names)}" style="${place}"${attrs.map(([name, value]) => ` ${name}="${escape(value)}"`).join('')}>`
		if (item.tag === 'img' || item.tag === 'input') return open
		const ordered = [...item.children.filter((child) => !child.over), ...item.children.filter((child) => child.over)]
		const content = item.markup ?? (item.text !== undefined ? escape(item.text) : ordered.map((child) => write(child, item)).join(''))
		return `${open}${content}</${item.tag}>`
	}

	try {
		const root = { x: region.x, y: region.y, width: region.width, height: region.height, children: [], css: 'overflow:hidden;', attrs: { class: 'pv-root' }, tag: 'div' }
		const ctx = { dx: 0, dy: 0, root, decoration: '' }
		alone = only ? document.querySelector(only) : null
		if (alone) await visit(alone, root, ctx)
		else {
			// The page's own background fills the frame, whichever of html and body carries it.
			for (const el of [document.documentElement, document.body]) {
				const cs = getComputedStyle(el)
				if (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none') {
					root.css += styles(cs, BOX.filter((prop) => prop.startsWith('background'))).replace(/background-(origin|clip):[^;]+;/g, '')
					break
				}
			}
			later(document.body, root, ctx)
			await inner(document.body, root, ctx)
		}
		for (const pseudo of pseudos) await standIn(pseudo)
		const html = write(root, { x: region.x, y: region.y })
		const css = [...rules.values()].map(({ name, css: body, extra }) => `.${name}{${body}}${extra ? `.${name}::placeholder{${extra}}` : ''}`).join('\n')
		return { html, css, urls: [...urls], notes: [...notes], count: html.split('<').length >> 1 }
	} finally {
		for (const undo of restore.reverse()) undo()
	}
}
