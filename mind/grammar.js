// Turns the grammars of mind_style.gd (Lark) into the notation that the engine in the browser reads (GBNF).
// It knows what the game uses and a little more: rules, "text", /pattern/, ( | ), ? * + and ~2 or ~0..5.
// Anything else is an error, because a rule left out would let the mind do what the world does not allow.

/** @param {string} lark @returns {string} */
export function toGBNF(lark) {
    lark = String(lark ?? "")
    if (lark.includes("::=")) return lark
    const rules = new Map()
    for (const line of joined(lark)) {
        const rule = line.match(/^\??(\w+)(?:\.\d+)?\s*:\s*(.*)$/s)
        if (!rule) throw new Error(`The grammar has a line I cannot read: ${line}`)
        const name = named(rule[1])
        if (rules.has(name)) throw new Error(`The grammar has two rules called ${rule[1]}`)
        rules.set(name, `${name} ::= ${body(rule[2])}`)
    }
    if (!rules.has("root")) throw new Error("The grammar has no start rule")
    return [...rules.values()].join("\n")
}

/** A rule may go on in the next line when that begins with | */
function joined(lark) {
    const rules = []
    for (const line of lark.split("\n").map(line => line.trim())) {
        if (line === "" || line.startsWith("//")) continue
        if (line.startsWith("|") && rules.length) rules[rules.length - 1] += " " + line
        else rules.push(line)
    }
    return rules
}

function named(rule) {
    return rule === "start" ? "root" : rule.replaceAll("_", "-")
}

function body(text) {
    const parts = /\s+|("(?:[^"\\]|\\.)*")(?!i)|\/((?:[^\/\\\[]|\\.|\[(?:[^\]\\]|\\.)*\])+)\/(?![a-z])|~(\d+)(?:\.\.(\d+))?|(\w+)|([()|?*+])/sy
    let out = ""
    while (parts.lastIndex < text.length) {
        const from = parts.lastIndex
        const part = parts.exec(text)
        if (!part) throw new Error(`The grammar has something I cannot read: ${text.slice(from, from + 40)}`)
        const [all, words, pattern, least, most, rule, sign] = part
        if (words) out += words
        else if (pattern) out += `(${ofPattern(pattern)})`
        else if (least) out += `{${least},${most ?? least}}`
        else if (rule) out += named(rule)
        else out += sign ?? " "
    }
    return out.trim()
}

// What \d, \w and \s stand for inside a set. Their opposites \D, \W and \S are not known here.
const CLASSES = { d: "0-9", w: "a-zA-Z0-9_", s: " \\t\\n\\r\\x0B\\x0C" }
// A backslash before a letter or a number means something of its own. Those not named here are refused, never read as that letter.
const LETTER = /\\[nrt]|\\[^a-zA-Z0-9]|[^\\]/suy

/** A regular expression, piece by piece. */
function ofPattern(pattern) {
    const pieces = /(\[(?:[^\]\\]|\\.)*\])|(\{\d+(?:,\d*)?\}|[?*+])|(\((?!\?)|[)|])|\\([dws])|(\.)|(\\[nrt]|\\[^a-zA-Z0-9]|[^\\^$({}\[\]])/suy
    const refuse = from => { throw new Error(`The grammar has a pattern I cannot read: ${pattern.slice(from)}`) }
    let out = ""
    let open = 0
    // A count needs something to count, and only one count may follow it: "a+?" would else become "maybe nothing".
    let countable = false
    while (pieces.lastIndex < pattern.length) {
        const from = pieces.lastIndex
        const piece = pieces.exec(pattern)
        if (!piece) refuse(from)
        const [, set, count, sign, kind, any, letter] = piece
        if (count && !countable) refuse(from)
        if (sign === "(") open++
        if (sign === ")" && --open < 0) refuse(from)
        countable = !count && sign !== "(" && sign !== "|"
        if (set) out += ofSet(set) ?? refuse(from)
        else if (count || sign) out += count ?? sign
        else if (kind) out += `[${CLASSES[kind]}]`
        else if (any) out += "[^\\n]"
        else out += ` "${quoted(letter)}" `
    }
    if (open) refuse(0)
    return out.trim()
}

/** [a-z\d_-] and the like. Nothing comes back when it has something unknown. */
function ofSet(set) {
    const no = set.startsWith("[^") ? "^" : ""
    const inside = set.slice(1 + no.length, -1)
    if (inside === "") return null
    let out = ""
    let at = 0
    const letter = () => {
        LETTER.lastIndex = at
        const found = LETTER.exec(inside)?.[0]
        if (!found) return null
        at = LETTER.lastIndex
        if (/^\\[nrt]$/.test(found)) return { sign: found, code: JSON.parse(`"${found}"`).codePointAt(0) }
        const plain = found.replace(/^\\/, "")
        // A ^ that comes first would turn the set around.
        return { sign: plain === "^" ? "\\x5E" : plain.replace(/[\\"\[\]-]/, "\\$&"), code: plain.codePointAt(0) }
    }
    while (at < inside.length) {
        const kind = inside.slice(at).match(/^\\([dws])/)
        if (kind) {
            out += CLASSES[kind[1]]
            at += 2
            continue
        }
        const first = letter()
        if (!first) return null
        out += first.sign
        // A dash at the end is only a dash.
        if (inside[at] !== "-" || at === inside.length - 1) continue
        at++
        const last = letter()
        if (!last || last.code < first.code) return null
        out += `-${last.sign}`
    }
    return `[${no}${out}]`
}

function quoted(letter) {
    if (/^\\[nrt\\]$/.test(letter)) return letter
    const plain = letter.replace(/^\\/, "")
    return plain === '"' ? '\\"' : plain
}
