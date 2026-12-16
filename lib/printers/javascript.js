const { EventEmitter } = require('node:events')
const { printIdentifier } = require('../components/identifier')
const { printStringLiteral, printPropertyAccess, printSingleLineComment } = require('./escaping')

/**
 * Forcefully overrides the .name property of a class.
 * See: https://github.com/microsoft/TypeScript/issues/442
 * @param {string} clazz - the class to override the name property for
 * @param {string} content - the content to set the name property to
 */
const overrideNameProperty = (clazz, content) => `Object.defineProperty(${printIdentifier(clazz)}, 'name', { value: ${printStringLiteral(content)} })`

class JavaScriptPrinter {
    #emitter = new EventEmitter()

    /**
     * @param {string} event - event name
     * @param {(...args: unknown[]) => void} listener - listener function
     */
    on (event, listener) { this.#emitter.on(event, listener); return this }

    /**
     * @param {string} event - event name
     * @param {unknown[]} args - event arguments
     */
    emit (event, ...args) { return this.#emitter.emit(event, ...args) }

    /**
     * @param {string} text - comment text
     */
    printSingleLineComment (text) {
        return printSingleLineComment(text)
    }

    /**
     * @param {string} name - name of the constant
     * @param {string} value - initial assignment to the constant
     */
    printConstant (name, value) {
        this.emit('identifier', name)
        return `const ${printIdentifier(name)} = ${value}`
    }

    /**
     * @abstract
     * @param {string} alias - what the import should be known as within the importing file
     * @param {string} from - the package/ location to import from
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printImport (alias, from) {
        throw Error('not implemented')
    }

    /**
     * @abstract
     * @param {string} alias - what the import should be known as within the importing file
     * @param {string} from - the package/ location to import from
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printDefaultImport (alias, from) {
        throw Error('not implemented')
    }

    /**
     * @abstract
     * @param {string[]} imports - the deconstructed elements
     * @param {string} from - the package/ location to import from
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printDeconstructedImport (imports, from) {
        throw Error('not implemented')
    }

    /**
     * @abstract
     * @param {string} name - name the export should be known as
     * @param {string} value - the value of the export
     * @param {{coalesce?: boolean}} [options] - additional options
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printExport (name, value, options = {}) {
        throw Error('not implemented')
    }

    /**
     * @abstract
     * @param {string} value - the value of the default export
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printDefaultExport (value) {
        throw Error('not implemented')
    }

    /**
     * @abstract
     * @param {string} file - the file name without extension
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    nameFile (file) {
        throw Error('not implemented')
    }
}

class ESMPrinter extends JavaScriptPrinter {
    /** @type {JavaScriptPrinter['printImport']} */
    printImport (alias, from) {
        this.emit('identifier', alias)
        return `import * as ${printIdentifier(alias)} from ${printStringLiteral(from)}`
    }

    /** @type {JavaScriptPrinter['printDefaultImport']} */
    printDefaultImport (alias, from) {
        this.emit('identifier', alias)
        return `import ${printIdentifier(alias)} from ${printStringLiteral(from)}`
    }

    /** @type {JavaScriptPrinter['printDeconstructedImport']} */
    printDeconstructedImport (imports, from) {
        for (const name of imports) this.emit('identifier', name)
        return `import { ${imports.map(printIdentifier).join(', ')} } from ${printStringLiteral(from + '/index.js')}`
    }

    /** @type {JavaScriptPrinter['printExport']} */
    printExport (name, value, options) {
        const op = options?.coalesce
            ? '??='
            : '='
        if (name.includes('.')) {
            const [head, ...parts] = name.split('.')
            return `${parts.reduce(printPropertyAccess, printIdentifier(head))} ${op} ${value}`
        }
        this.emit('identifier', name)
        return `export const ${printIdentifier(name)} = ${value}`
    }

    /** @type {JavaScriptPrinter['printDefaultExport']} */
    printDefaultExport (value) {
        return `export default ${value}`
    }

    /** @type {JavaScriptPrinter['nameFile']} */
    nameFile (file) {
        return `${file}.mjs`
    }
}

class CJSPrinter extends JavaScriptPrinter {
    /** @type {JavaScriptPrinter['printImport']} */
    printImport (alias, from) {
        this.emit('identifier', alias)
        return `const ${printIdentifier(alias)} = require(${printStringLiteral(from)})`
    }

    /** @type {JavaScriptPrinter['printDefaultImport']} */
    printDefaultImport (alias, from) {
        this.emit('identifier', alias)
        return `const ${printIdentifier(alias)} = require(${printStringLiteral(from)})`
    }

    /** @type {JavaScriptPrinter['printDeconstructedImport']} */
    printDeconstructedImport (imports, from) {
        for (const name of imports) this.emit('identifier', name)
        return `const { ${imports.map(printIdentifier).join(', ')} } = require(${printStringLiteral(from)})`
    }

    /** @type {JavaScriptPrinter['printExport']} */
    printExport (name, value, options) {
        const op = options?.coalesce
            ? '??='
            : '='
        // Emit the top-level segment of the name — module.exports.X makes X reachable as a property.
        this.emit('identifier', name.includes('.') ? name.slice(0, name.indexOf('.')) : name)
        return `${name.split('.').reduce(printPropertyAccess, 'module.exports')} ${op} ${value}`
    }

    /** @type {JavaScriptPrinter['printDefaultExport']} */
    printDefaultExport (value) {
        // not exactly "default", but you catch the drift...
        return `module.exports = ${value}`
    }

    /** @type {JavaScriptPrinter['nameFile']} */
    nameFile (file) {
        return `${file}.js`
    }
}

/** @typedef {JavaScriptPrinter} Printer */

module.exports = {
    CJSPrinter,
    ESMPrinter,
    overrideNameProperty
}
