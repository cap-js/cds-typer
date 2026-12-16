const { createHash } = require('node:crypto')
const { LOG } = require('../logging')
const { printStringLiteral, isIdentifierSyntax } = require('../printers/escaping')

// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Lexical_grammar
const JS_RESERVED = new Set([
    'abstract',
    'arguments',
    'await',
    'boolean',
    'break',
    'byte',
    'case',
    'catch',
    'char',
    'class',
    'const',
    'continue',
    'debugger',
    'default',
    'delete',
    'do',
    'double',
    'else',
    'enum',
    'eval',
    'export',
    'extends',
    'false',
    'final',
    'finally',
    'float',
    'for',
    'function',
    'goto',
    'if',
    'implements',
    'import',
    'in',
    'instanceof',
    'int',
    'interface',
    'let',
    'long',
    'native',
    'new',
    'null',
    'object',
    'package',
    'private',
    'protected',
    'public',
    'return',
    'short',
    'static',
    'super',
    'switch',
    'synchronized',
    'this',
    'throw',
    'throws',
    'transient',
    'true',
    'try',
    'typeof',
    'var',
    'void',
    'volatile',
    'while',
    'with',
    'yield',
])

/**
 * Prints a property name, quoting names that are not identifier syntax.
 * This is not suitable for binding identifiers; use {@link printIdentifier} there.
 * @param {string} ident - the identifier to enquote
 * @returns {string} the enquoted identifier
 */
const enquote = ident => isIdentifierSyntax(ident) ? ident : printStringLiteral(ident)

/**
 * Validates a binding identifier before it is emitted into executable syntax.
 * Property names and string values must use their respective printers instead.
 * @param {string} name - normalized binding identifier
 * @returns {string}
 */
const printIdentifier = name => {
    if (!isIdentifierSyntax(name) || JS_RESERVED.has(name)) {
        throw new Error(`Invalid generated binding identifier: ${JSON.stringify(name)}`)
    }
    return name
}

/**
 * Returns the last part of a dot-separated identifier.
 * @param {string} ident - the identifier to extract the last part from
 * @returns {string} the last part of the identifier
 */
const last = ident => ident.split('.').at(-1) ?? ident

/**
 * Normalises the name of a service or entity.
 * This function is suited to normalise class names.
 * To handle properties with exotic characters, see {@link enquote}.
 * @param {string} name - name of the entity or fq thereof.
 */
const normalise = name => {
    const namespace = name.split('.').slice(0, -1)
    const unqualified = /** @type {string} */ (name.split('.').at(-1))
    let normalised = /^[a-zA-Z]/.test(unqualified) && isIdentifierSyntax(unqualified)
        ? unqualified
        : `__${unqualified.replaceAll(/[^a-zA-Z0-9]/g, '_')}`
    if (/^_+$/.test(normalised)) {
        // very rare case when the entire name consists of non-alphanumeric characters (Kanji, etc)
        // That would leave us with just underscores,
        // which has high potential of colliding with other such names
        // -> fall back to hash. Hashes still bear a small risk of collision, but much lower.
        // Prepend underscore to avoid problems with hashes starting with a digit.
        normalised = '_' + createHash('md5').update(name).digest('hex')
    }
    if (JS_RESERVED.has(normalised)) {
        normalised = `__${name}`
    }
    return {
        original: name,
        unqualified,
        normalised: [...namespace, normalised].filter(Boolean).join('.'),
        wasNormalised: unqualified !== normalised
    }
}

class Identifier {
    /** @type {string} */
    plain
    /** @type {string[]} */
    scope = []
    /** @type {Identifier | null} */
    #from = null
    /** @type {Identifier | undefined} */
    #normalised
    /** @type {boolean} */
    #sealed = false

    /**
     * @returns whether normalisation was applied. This does not mean the identifier has changed!
     * If it did not require normalisation, this will be true regardless.
     * {@link Identifier#isChangedFromNormalisation} tells whether the identifier actually changed.
     */
    get isNormalised () {
        return this.#sealed || Boolean(this.#from)
    }

    /**
     * @returns whether the identifier actually changed due to normalisation.
     */
    get isChangedFromNormalisation () {
        return this.isNormalised && this.#from !== null && this.plain !== this.#from.plain
    }

    /**
     * @returns {Identifier}
     */
    get normalised () {
        return this.isNormalised
            ? this
            : this.#normalised ??= new Identifier(normalise(this.plain).normalised, this.scope, this)
    }

    get scoped () {
        return [...this.scope, this.plain].join('.')
    }

    /**
     * @param {string | Identifier} name - the inflected name
     * @param {string[]} [scope] - the scope of the identifier
     * @param {Identifier | null} [from] - the original inflection if this is a normalised one
     * @param {boolean} [sealed] - whether the identifier should be sealed to prevent further normalisation (e.g., for inline declarations).
     *  Setting this to true also prevents automatic scope splitting for identifiers with dots.
     * @example
     * ```js
     * new Identifier('Books.texts')  // name: 'texts', scope: ['Books']
     * new Identifier('text', ['Books']) // name: 'text', scope: ['Books']
     * new Identifier(new Identifier('Books.text'), ['Books']) // name: 'text', scope: ['Books'] -> as explicit scope is passed, the original name is retained as is!
     * new Identifier('{x: Books.text}', null, true) // name: '{x: Books.text}', scope: [] -> as sealed is true, the original name is retained as is, and no scope splitting is applied, even though there are dots in the name!
     * ```
     */
    constructor (name, scope = [], from = null, sealed = false) {
        this.plain = typeof name === 'string' ? name : name.plain
        this.scope = scope
        this.#from = from
        this.#sealed = sealed
        if (from && name !== from.plain) {
            LOG.debug(`Identifier '${from.plain}' was normalised to '${name}'.`)
        }
        if (this.plain.includes('.') && !this.scope.length && !sealed) {
            const parts = this.plain.split('.')
            this.plain = /** @type {string} */ (parts.at(-1))
            this.scope = parts.slice(0, -1)
            LOG.debug(`Identifier with dots without explicitly specified scope detected. Split into scope '${this.scope.join('.')}' and name '${this.plain}'.`)
        }
    }
}

module.exports = {
    enquote,
    printIdentifier,
    last,
    Identifier,
}
