import type {
	FindResult,
	MemoiristOptions,
	Node,
	ParamNode,
	ProcessParam
} from './type'

export type {
	FindResult,
	MaybeArray,
	MemoiristOptions,
	Node,
	ParamNode,
	ProcessParam
} from './type'

// Every `| 0` keeps it provably int32 under `bun compile`
// Without it, it's typed as double and AOT `find` is ~1.5x slower
function setInert<T>(node: Node<T>, code: number, child: Node<T>) {
	const inert = node.inert

	if (inert === null) {
		node.inert = [child]
		node.inertMin = code

		return
	}

	const min = node.inertMin

	if (code < min) {
		// Re-base so the lowest code stays at index 0
		const shift = (min - code) | 0
		const rebased: Node<T>[] = new Array(inert.length + shift)

		for (let i = 0; i < inert.length; i++)
			if (inert[i] !== undefined) rebased[i + shift] = inert[i]

		rebased[0] = child
		node.inert = rebased
		node.inertMin = code

		return
	}

	inert[code - min] = child
}

function getInert<T>(node: Node<T>, code: number): Node<T> | undefined {
	const index = (code - node.inertMin) | 0

	return index >= 0 ? node.inert![index] : undefined
}

function createNode<T>(part: string, inert?: Node<T>[]): Node<T> {
	const node: Node<T> = {
		part,
		store: null,
		nullProto: false,
		paramStore: null,
		storeNames: null,
		inert: null,
		inertMin: 0,
		params: null,
		wildcardStore: null,
		wildcardStoreNames: null
	}

	if (inert)
		for (const child of inert)
			setInert(node, child.part.charCodeAt(0) | 0, child)

	return node
}

function resetNode<T>(node: Node<T>, part: string, inert: Node<T>[]): void {
	node.part = part
	node.store = null
	node.nullProto = false
	node.paramStore = null
	node.storeNames = null
	node.inert = null
	node.inertMin = 0

	for (const child of inert)
		setInert(node, child.part.charCodeAt(0) | 0, child)

	node.params = null
	node.wildcardStore = null
	node.wildcardStoreNames = null
}

function cloneNode<T>(node: Node<T>, part: string): Node<T> {
	return {
		...node,
		part
	}
}

function createParamNode<T>(): ParamNode<T> {
	return {
		store: null,
		storeNames: null,
		nullProto: false,
		inert: null
	}
}

function composeOnParam(fns: ProcessParam[]): ProcessParam {
	return function (value, key) {
		let current: unknown = value
		let mutated = false

		for (let i = 0; i < fns.length; i++) {
			const result = fns[i](current as string, key)
			if (result !== undefined) {
				current = result
				mutated = true
			}
		}

		return mutated ? current : undefined
	}
}

const wildcardLeaf = <T>(
	node: Node<T>,
	url: string,
	value: string,
	onParam: ProcessParam | undefined,
	depth: number
): FindResult<T> => ({
	store: node.wildcardStore!,
	params:
		depth === 0
			? seedParams('*', value, onParam, node.nullProto)
			: buildParams(
					url,
					node.wildcardStoreNames!,
					depth,
					onParam,
					node.nullProto,
					value
				)
})

const needsNullProto = (names: string[]) => names.indexOf('__proto__') !== -1

function seedParams(
	name: string,
	value: unknown,
	onParam: ProcessParam | undefined,
	nullProto: boolean
) {
	// Plain object unless the route names a param `__proto__`
	const params: Record<string, any> = nullProto ? Object.create(null) : {}
	params[name] = onParam ? applyParam(value, name, onParam) : value

	return params
}

function buildParams(
	url: string,
	names: string[],
	count: number,
	onParam: ProcessParam | undefined,
	nullProto: boolean,
	leafValue?: string
) {
	const params: Record<string, any> = nullProto ? Object.create(null) : {}

	for (let i = 0; i < count; i = (i + 1) | 0) {
		const name = names[i]
		const value: unknown = url.substring(paramStarts[i], paramEnds[i])
		params[name] = onParam ? applyParam(value, name, onParam) : value
	}

	if (leafValue !== undefined) {
		const name = names[count]
		params[name] = onParam
			? applyParam(leafValue, name, onParam)
			: leafValue
	}

	return params
}

const applyParam = (value: unknown, name: string, onParam: ProcessParam) =>
	onParam(value as string, name) ?? value

const paramStarts: number[] = []
const paramEnds: number[] = []

const optionalParamsRegex = /(\/:\w+\?)/g

function splitPath(path: string): [string[], string[]] {
	const inertParts: string[] = []
	const paramParts: string[] = []

	// `start` opens the current inert part, `from` is where to look for the next
	// ':' — they diverge when a ':' turns out not to begin a param
	let start = 0
	let from = 0

	for (;;) {
		const colon = path.indexOf(':', from)

		if (colon === -1) {
			inertParts.push(path.slice(start))
			break
		}

		// `.+?` needs at least one character, so the closing '/' is at colon + 2
		let end = path.indexOf('/', colon + 2)
		if (end === -1) end = path.length

		if (end - colon < 2) {
			// A trailing ':' with nothing to capture
			from = colon + 1
			continue
		}

		const token = path.slice(colon, end)

		if (token.indexOf('\n') !== -1) {
			from = colon + 1
			continue
		}

		inertParts.push(path.slice(start, colon))
		paramParts.push(token)

		start = end
		from = end
	}

	return [inertParts, paramParts]
}

export class Memoirist<T> {
	root: Record<string, Node<T>> = Object.create(null)
	onParam?: ProcessParam
	loosePath = false

	constructor(options?: MemoiristOptions) {
		if (options?.loosePath) this.loosePath = true

		const onParam = options?.onParam
		if (onParam)
			this.onParam = Array.isArray(onParam)
				? onParam.length === 1
					? onParam[0]
					: composeOnParam(onParam)
				: onParam
	}

	add(method: string, path: string, store: T): FindResult<T>['store'] {
		if (!path) path = '/'
		else if (path[0] !== '/') path = `/${path}`

		const isWildcard = path[path.length - 1] === '*'
		const optionalParams =
			path.indexOf('?') !== -1 ? path.match(optionalParamsRegex) : null

		if (optionalParams) {
			const segments = path.slice(1).split('/')
			const isOptional = (s: string) =>
				s.length > 1 &&
				s.charCodeAt(0) === 58 /* ':' */ &&
				s.charCodeAt(s.length - 1) === 63 /* '?' */

			let tailStart = segments.length
			while (tailStart > 0 && isOptional(segments[tailStart - 1]))
				tailStart--

			let midIdx = -1
			for (let i = 0; i < tailStart; i++)
				if (isOptional(segments[i])) {
					midIdx = i
					break
				}

			if (midIdx !== -1) {
				const without = segments.slice()
				without.splice(midIdx, 1)
				this.add(method, '/' + without.join('/'), store)

				const kept = segments.slice()
				kept[midIdx] = kept[midIdx].slice(0, -1)
				this.add(method, '/' + kept.join('/'), store)
				return store
			}

			const head = segments.slice(0, tailStart)
			const fullTail = segments
				.slice(tailStart)
				.map((s) => s.slice(0, -1))

			for (let k = 0; k <= fullTail.length; k++) {
				const parts = head.concat(fullTail.slice(0, k))
				const newPath = parts.length === 0 ? '/' : '/' + parts.join('/')
				this.add(method, newPath, store)
			}

			return store
		}

		if (isWildcard)
			// Slice off trailing '*'
			path = path.slice(0, -1)

		const [inertParts, paramParts] = splitPath(path)

		if (inertParts[inertParts.length - 1] === '') inertParts.pop()

		let node: Node<T>

		if (!this.root[method]) node = this.root[method] = createNode<T>('/')
		else node = this.root[method]

		let paramPartsIndex = 0
		const paramNames: string[] = []

		for (let i = 0; i < inertParts.length; ++i) {
			let part = inertParts[i]

			if (i > 0) {
				// Set param on the node
				const param = paramParts[paramPartsIndex++].slice(1)
				paramNames.push(param)

				if (node.params === null) node.params = createParamNode()

				const params = node.params

				if (params.inert === null) {
					node = params.inert = createNode(part)
					continue
				}

				node = params.inert
			}

			for (let j = 0; ; ) {
				if (j === part.length) {
					if (j < node.part.length) {
						// Move the current node down
						const childNode = cloneNode(node, node.part.slice(j))
						resetNode(node, part, [childNode])
					}
					break
				}

				if (j === node.part.length) {
					// Add static child
					const inert =
						node.inert === null
							? undefined
							: getInert(node, part.charCodeAt(j) | 0)

					if (inert) {
						// Re-run loop with existing static node
						node = inert
						part = part.slice(j)
						j = 0
						continue
					}

					// Create new node
					const childNode = createNode<T>(part.slice(j))
					setInert(node, part.charCodeAt(j) | 0, childNode)
					node = childNode

					break
				}

				if (part[j] !== node.part[j]) {
					// Split the node
					const existingChild = cloneNode(node, node.part.slice(j))
					const newChild = createNode<T>(part.slice(j))

					resetNode(node, node.part.slice(0, j), [
						existingChild,
						newChild
					])

					node = newChild

					break
				}

				++j
			}
		}

		if (paramPartsIndex < paramParts.length) {
			// The final part is a parameter
			const name = paramParts[paramPartsIndex].slice(1)
			paramNames.push(name)

			if (node.params === null) node.params = createParamNode()

			node.params.store = store
			node.params.storeNames = paramNames
			node.params.nullProto = needsNullProto(paramNames)

			return node.params.store!
		}

		if (isWildcard) {
			// The final part is a wildcard
			paramNames.push('*')

			node.wildcardStore = store
			node.wildcardStoreNames = paramNames
			node.nullProto = needsNullProto(paramNames)

			return node.wildcardStore!
		}

		// The final part is static
		if (paramNames.length === 0) node.store = store
		else {
			node.paramStore = store
			node.storeNames = paramNames
			node.nullProto = needsNullProto(paramNames)
		}

		return store
	}

	find(method: string, url: string): FindResult<T> | null {
		const root = this.root[method]
		if (!root) return null

		const found = matchRoute(url, url.length, root, 0, this.onParam, 0)
		if (found || !this.loosePath || url.length <= 1) return found

		const loose =
			url.charCodeAt(url.length - 1) === 47 ? url.slice(0, -1) : url + '/'

		return matchRoute(loose, loose.length, root, 0, this.onParam, 0)
	}
}

function matchRoute<T>(
	url: string,
	urlLength: number,
	node: Node<T>,
	startIndex: number,
	onParam: ProcessParam | undefined,
	depth: number
): FindResult<T> | null {
	const part = node.part
	const length = part.length
	const endIndex = (startIndex + length) | 0

	if (length > 1) {
		if (endIndex > urlLength) return null

		// Using a loop is faster for short strings
		if (length < 15) {
			for (let i = 1, j = startIndex + 1; i < length; ++i, ++j)
				if (part.charCodeAt(i) !== url.charCodeAt(j)) return null
		} else if (url.slice(startIndex, endIndex) !== part) return null
	}

	// Reached the end of the URL
	if (endIndex === urlLength) {
		// No params can be written into this one, so a plain literal is safe
		if (node.store !== null) return { store: node.store, params: {} }

		if (node.paramStore !== null)
			return {
				store: node.paramStore,
				params: buildParams(
					url,
					node.storeNames!,
					depth,
					onParam,
					node.nullProto
				)
			}

		if (node.wildcardStore !== null)
			return wildcardLeaf(node, url, '', onParam, depth)

		return null
	}

	// Check for a static leaf
	if (node.inert !== null) {
		const inert = getInert(node, url.charCodeAt(endIndex) | 0)

		if (inert !== undefined) {
			const route = matchRoute(
				url,
				urlLength,
				inert,
				endIndex,
				onParam,
				depth
			)

			if (route !== null) return route
		}
	}

	// Check for dynamic leaf
	if (node.params !== null) {
		const { store, storeNames, inert } = node.params
		const slashIndex = url.indexOf('/', endIndex) | 0

		if (slashIndex !== endIndex) {
			// Params cannot be empty
			if (slashIndex === -1 || slashIndex >= urlLength) {
				if (store !== null) {
					const names = storeNames!
					const leaf = url.substring(endIndex, urlLength)

					return {
						store,
						params:
							depth === 0
								? seedParams(
										names[0],
										leaf,
										onParam,
										node.params!.nullProto
									)
								: buildParams(
										url,
										names,
										depth,
										onParam,
										node.params!.nullProto,
										leaf
									)
					}
				}
			} else if (inert !== null) {
				paramStarts[depth] = endIndex
				paramEnds[depth] = slashIndex

				const route = matchRoute(
					url,
					urlLength,
					inert,
					slashIndex,
					onParam,
					(depth + 1) | 0
				)

				if (route !== null) return route
			}
		}
	}

	// Check for wildcard leaf
	if (node.wildcardStore !== null)
		return wildcardLeaf(
			node,
			url,
			url.substring(endIndex, urlLength),
			onParam,
			depth
		)

	return null
}

export default Memoirist
