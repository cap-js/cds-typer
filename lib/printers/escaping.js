'use strict'

/**
 * Prints a complete JavaScript/TypeScript string literal, not a binding identifier.
 * Keep raw model names unchanged and encode them only at the point of emission.
 * @param {string} value - raw string value
 * @returns {string}
 */
const printStringLiteral = value => JSON.stringify(value)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')

/**
 * Tests identifier syntax only; binding identifiers must also exclude reserved words.
 * Compare the entire match because `$` may match before a final line terminator.
 * @param {string} name - raw identifier or property name
 * @returns {boolean}
 */
const isIdentifierSyntax = name => /^[_$a-zA-Z][$\w]*$/.exec(name)?.[0] === name

/**
 * Prints access to a single property. Dots in the name are data, not a path.
 * The target must already be a trusted expression.
 * @param {string} target - trusted target expression
 * @param {string} name - raw property name
 * @returns {string}
 */
const printPropertyAccess = (target, name) => isIdentifierSyntax(name)
    ? `${target}.${name}`
    : `${target}[${printStringLiteral(name)}]`

/**
 * Prints a comment without allowing line terminators to introduce executable code.
 * @param {string} text - raw comment text
 * @returns {string}
 */
const printSingleLineComment = text => `// ${text.replace(/\r\n|[\r\n\u2028\u2029]/g, '\n// ')}`

module.exports = { printStringLiteral, printPropertyAccess, printSingleLineComment, isIdentifierSyntax }
