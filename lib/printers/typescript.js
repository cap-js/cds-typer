const { createMember } = require('../components/class')
const { isType, isEnum, isDraftEnabled } = require('../csn')
const { stringIdent, unionOf, intersectionOf, docify, keysOf, elementsOf, draftsOf, draftOf } = require('./wrappers')
const { SourceFile, Buffer } = require('../file')
const { asClassIdentifier, asAspectFnIdentifier } = require('../resolution/entity')
const { empty } = require('../components/typescript')
const { configuration } = require('../config')
const { stringifyEnumType, csnToEnumPairs } = require('../components/enum')
const { Identifier, printIdentifier } = require('../components/identifier')
const { printStringLiteral, printSingleLineComment } = require('./escaping')

/** @typedef {import('../typedefs').printer.PrintContext} PrintContext */
/** @typedef {import('../csn').EntityCSN} EntityCSN */
/** @typedef {import('../typedefs').resolver.EnumCSN} EnumCSN */
/** @typedef {import('../typedefs').resolver.EntityInfo} EntityInfo */


/**
 * Indent each line of a string by a specified number of spaces
 * @param {string | string[]} [str] - the string to indent
 * @param {number} spaces - number of spaces to indent
 */
function indent(str, spaces = 2) {
    if (!str) return ''
    const indentation = ' '.repeat(spaces)
    return (Array.isArray(str) ? str : str.split('\n'))
        .map(line => line ? indentation + line : line)
}

class TypeScriptPrinter {
    /**
     * Resolver instance, set temporarily when needed by helper methods
     * @type {import('../resolution/resolver').Resolver | undefined}
     */
    resolver

    /**
     * @type {import('../visitor').Visitor}
     */
    #visitor

    /**
     * @param {import('../visitor').Visitor} visitor - the visitor instance to use for printing
     */
    constructor (visitor) {
        this.#visitor = visitor
    }

    /**
     * @abstract
     * @param {PrintContext} ctx - context containing all data needed for printing
     * @returns {string[]}
     */
    // eslint-disable-next-line no-unused-vars
    printAspectFunction (ctx) {
        throw Error('not implemented')
    }

    /**
     * @abstract
     * @param {PrintContext} ctx - context containing all data needed for printing
     * @returns {string[]}
     */
    // eslint-disable-next-line no-unused-vars
    printAspect(ctx) {
        throw Error('not implemented')
    }


    /**
     * @abstract
     * @param {PrintContext} ctx - context containing all data needed for printing
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printKindProperty(ctx) {
        throw Error('not implemented')
    }

    /**
     * Prints the const declaration part of an enum
     * @abstract
     * @param {import('../typedefs').printer.EnumPrintContext} ctx - context containing enum data
     * @returns {string}
     */
    // eslint-disable-next-line no-unused-vars
    printEnumConst(ctx) {
        throw Error('not implemented')
    }

    /**
     * @param {string} fq - fully qualified name of the entity
     * @param {string} clean - the clean name of the entity
     * @param {boolean} [isPlural] - `true` if passed entity is plural
     */
    #staticClassContents(fq, clean, isPlural = false) {
        if (!isDraftEnabled(fq)) return []
        return [`static drafts: ${isPlural ? draftsOf(clean) : draftOf(clean)}`]
    }

    /**
     * Prints the singular class extending its own aspect.
     * @param {object} ctx - context
     * @param {string} ctx.clean - the clean name of the entity
     * @param {string} ctx.aspectFunctionName - the name of the aspect function to apply to the base class
     * @param {SourceFile} ctx.baseDefinitions - the base definitions to extend, used for determining the file to import from
     * @param {string} ctx.fq - fully qualified name of the entity
     */
    printSingularClass({clean, aspectFunctionName, baseDefinitions, fq}) {
        // plural can not be a type alias to $singular[] but needs to be a proper class instead,
        // so it can get passed as value to CQL functions.
        return [
            `export class ${printIdentifier(clean)} extends ${printIdentifier(aspectFunctionName)}(${baseDefinitions.path.asIdentifier()}.Entity) {`,
            ...indent(this.#staticClassContents(fq, clean).join('\n'), 2),
            '}'
        ]
    }

    /**
     * @param {object} ctx - context
     * @param {string} ctx.fq - full qualifier
     * @param {import('../resolution/resolver').Inflection} ctx.inflection - entity inflection
     */
    printPluralClass({fq, inflection: { singular, plural }}) {
        const additionalProperties = this.#staticClassContents(fq, singular.plain, true)
        additionalProperties.push('$count?: number')
        return [
            `export class ${printIdentifier(plural.normalised.plain)} extends Array<${printIdentifier(singular.normalised.plain)}> {`,
            ...indent(additionalProperties.join('\n'), 2),
            '}'
        ]
    }

    /**
     * Stringifies function parameters in preparation of passing them to {@link SourceFile.stringifyLambda}.
     * Resolves all parameters to a pair of parameter name and name of the resolved type.
     * Also filters out parameters that indicate a binding parameter ({@link https://cap.cloud.sap/docs/releases/jan23#simplified-syntax-for-binding-parameters}).
     * @param {import('../typedefs').resolver.OperationCSN['params']} params - parameter list as found in CSN.
     * @param {SourceFile} file - source file relative to which the parameter types should be resolved.
     * @returns {import('../typedefs').visitor.ParamInfo[]} tuple of name, modifier, type and doc.
     */
    #stringifyFunctionParams(params, file) {
        return Object.entries(params ?? {})
            // filter params of type '[many] $self', as they are not to be part of the implementation
            .filter(([, type]) => type?.type !== '$self' && type.items?.type !== '$self')
            .map(([name, type]) => ({
                name,
                modifier: this.#visitor.resolver.isOptional(type) && !this.#visitor.resolver.isMandatory(type)
                    ? '?'
                    : '',
                type: this.#stringifyFunctionParamType(type, file),
                doc: docify(type.doc).join('\n'),
            }))
    }

    /**
     * @param {EntityCSN | EnumCSN} type - type
     * @param {SourceFile} file - the file to resolve types into
     */
    #stringifyFunctionParamType(type, file) {
        // if type.type is not 'cds.String', 'cds.Integer', ..., then we are actually looking
        //  at a named enum type. In that case also resolve that type name
        const isNamedEnumType = isEnum(type) && this.#visitor.resolver.builtinResolver.resolveBuiltin(type.type)
        if (isNamedEnumType) return stringifyEnumType(csnToEnumPairs(type))
        const paramType = this.#visitor.resolver.resolveAndRequire(type, file)
        return this.#visitor.inlineDeclarationResolver.getPropertyDatatype(
            paramType,
            paramType.typeName  // Use typeName which includes namespace prefix
        )
    }

    /**
     * Public method to stringify function parameters. Can be called from visitor.
     * @param {object} params - parameters object
     * @param {import('../typedefs').resolver.OperationCSN['params']} params.params - parameter list as found in CSN
     * @param {SourceFile} params.file - source file relative to which the parameter types should be resolved
     * @param {import('../resolution/resolver').Resolver} params.resolver - the resolver to use for type resolution
     * @param {import('../components/inline').FlatInlineDeclarationResolver | import('../components/inline').StructuredInlineDeclarationResolver} params.inlineDeclarationResolver - the inline declaration resolver
     * @returns {import('../typedefs').visitor.ParamInfo[]} tuple of name, modifier, type and doc
     */
    stringifyFunctionParams({params, file, resolver, inlineDeclarationResolver}) {
        this.resolver = resolver
        this.inlineDeclarationResolver = inlineDeclarationResolver
        try {
            return this.#stringifyFunctionParams(params, file)
        } finally {
            this.resolver = undefined
            this.inlineDeclarationResolver = undefined
        }
    }

    /**
     * @abstract
     * @protected
     * @returns {string[]}
     */
    getActionModifiers () {  throw new Error('not implemented') }

    /**
     * @param {object} params - parameters object
     * @param {import('../csn').EntityCSN} params.entity - the entity to print the actions for
     * @param {string} params.clean - the clean entity name
     * @param {import('../typedefs').resolver.EntityInfo[]} params.ancestors - the fully qualified names of the ancestors of the entity
     * @param {import('../file').SourceFile} params.file - the file the entity is being printed into
     * @param {import('../resolution/resolver').Resolver} params.resolver - the resolver to use for type resolution
     * @param {import('../components/inline').FlatInlineDeclarationResolver | import('../components/inline').StructuredInlineDeclarationResolver} params.inlineDeclarationResolver - the inline declaration resolver
     * @returns {string[]} the static actions member declaration
     */
    printStaticActions({entity, clean, ancestors, file, resolver, inlineDeclarationResolver}) {
        // TODO: refactor away All these printing functionalities need to go
        const actions = Object.entries(entity.actions ?? {})
        const inherited = ancestors
            // Filter out ancestors whose class name matches the current class to avoid circular references
            .filter(a => {
                const ancestorClassName = isType(a.csn) ? a.entityName : a.inflection.singular?.plain
                return ancestorClassName !== clean
            })
            .map(a => `typeof ${asClassIdentifier({info: a, relative: file.path})}.actions`)

        // Temporarily use the resolver and inlineDeclarationResolver for this method
        this.resolver = resolver
        this.inlineDeclarationResolver = inlineDeclarationResolver
        try {
            const prefix = `${this.getActionModifiers().join(' ')} `

            if (actions.length) {
                const actionsBuffer = new Buffer()
                for (const [aname, action] of actions) {
                    const [opener, content, closer] = SourceFile.stringifyLambda({
                        self: clean,
                        name: aname,
                        parameters: this.#stringifyFunctionParams(action.params, file),
                        returns: action.returns
                            ? this.#visitor.resolver.resolveAndRequire(action.returns, file).typeName
                            : 'any',
                        kind: action.kind,
                        doc: docify(action.doc)})
                    actionsBuffer.addIndentedBlock(opener, content, closer)
                }
                return [
                    `${prefix}actions: ${intersectionOf(...inherited, '{')}`,
                    ...indent(actionsBuffer.parts, 2),
                    '};',
                ]
            } else {
                return [`${prefix}actions: ${intersectionOf(...inherited, empty)};`]
            }
        } finally {
            this.resolver = undefined
            this.inlineDeclarationResolver = undefined
        }
    }

    /**
     * @param {object} params - parameters object
     * @param {string} params.clean - the clean name of the entity
     * @param {import('../typedefs').resolver.EntityInfo[]} params.ancestors - ancestors infos to include in they type
     * @param {SourceFile} params.file - the file the entity is being printed into
     * @returns {string} the static keys member declaration
     */
    printStaticKeys({clean, ancestors, file}) {
        const ancestorKeys = ancestors
            .filter(a => Object.entries(a.csn.keys ?? {}).length)
            // Filter out ancestors whose class name matches the current class to avoid circular references
            // This happens when a nested entity has the same @singular as its ancestor
            .filter(a => {
                const ancestorClassName = isType(a.csn) ? a.entityName : a.inflection.singular?.plain
                return ancestorClassName !== clean
            })
            .map(a => `typeof ${asClassIdentifier({info: a, relative: file.path})}.keys`)
        return createMember({
            name: 'keys',
            type: intersectionOf(keysOf(clean), ...ancestorKeys),
            isDeclare: !configuration.outputDTsFiles,
            isStatic: !configuration.outputDTsFiles,
            isReadonly: true,
        })
    }

    /**
     * @param {object} params - parameters object
     * @param {string} params.clean - the clean name of the entity
     * @returns {string} the static elements member declaration
     */
    printStaticElements({clean}) {
        return createMember({
            name: 'elements',
            type: elementsOf(clean),
            isDeclare: !configuration.outputDTsFiles,
            isStatic: !configuration.outputDTsFiles,
            isReadonly: true
        })
    }

    /**
     * Prints an export statement for a symbol that is exported under an alias
     * @param {string} symbol - the name of the symbol to export
     * @param {string} alias - the singular inflection of the entity, containing both the normalised and non-normalised version of the singular name
     */
    printExportAs(symbol, alias) {
        return `export { ${printIdentifier(symbol)} as ${printStringLiteral(alias)} }`
    }

    /**
     * @param {string} comment - comment text after the "// "
     */
    printSingleLineComment(comment) {
        return printSingleLineComment(comment)
    }

    /**
     * @param {object} params - parameters object
     * @param {string} params.target - the target of the defineProperty call
     * @param {string} params.property - the property to define
     * @param {string} params.value - the value to define the property with
     */
    printDefineProperty({target, property, value}) {
        return `Object.defineProperty(${printIdentifier(target)}, ${printStringLiteral(property)}, { value: ${value} })`
    }

    /**
     * @param {object} params - parameters
     * @param {string | string[]} [params.doc] - docstring
     * @param {string | string[]} params.body - body
     */
    printService({ doc, body }) {
        return [
            ...docify(doc),
            'export default class {',
            ...indent(body, 2),
            '}'
        ]
    }

    /**
     * @abstract
     * @param {object} params - parameters
     * @param {string} params.entityName - name of entity
     * @param {Buffer} params.body - properties of event
     * @returns {string[]}
     */
    // eslint-disable-next-line no-unused-vars
    printEvent({entityName, body}) {
        throw Error('not implemented')
    }
}

// for printing .ts files (--output_dts_files false)
class ImplementationPrinter extends TypeScriptPrinter {
    getActionModifiers () {
        return ['declare', 'static', 'readonly' ]
    }

    /** @type {TypeScriptPrinter['printAspectFunction']} */
    printAspectFunction (ctx) {
        return [
            `export function ${printIdentifier(ctx.aspectFunctionName)}<TBase extends new (...args: any[]) => object>(Base: TBase) {`,
            ...indent(ctx.body, 2),
            '}'
        ]
    }

    /** @type {TypeScriptPrinter['printAspect']} */
    printAspect(ctx) {
        const chain = (ctx.ancestorInfos ?? [])
            .toReversed()
            .reduce((wrapped, ancestor) => `${asAspectFnIdentifier({info: ancestor, wrapper: ctx.identAspect ?? (n => `_${n}Aspect`), relative: ctx.filePath})}(${wrapped})`, 'Base')
        const props = ctx.properties?.parts?.length ? ctx.properties.join('\n') : ''
        const statics = ctx.staticMembers?.parts?.length ? ctx.staticMembers.join('\n') : ''
        const keysEtc = ctx.keysElementsActions?.parts?.length ? ctx.keysElementsActions.join('\n') : ''
        const classBody = [props, statics, keysEtc]
            .filter(Boolean)
            .join('\n')
        return [
            `return class ${printIdentifier(ctx.clean)} extends ${chain} {`,
            ...indent(classBody, 2),
            '};'
        ]
    }

    /** @type {TypeScriptPrinter['printKindProperty']} */
    printKindProperty(ctx) {
        return createMember({
            name: 'kind',
            type: unionOf(...['entity', 'type', 'aspect'].map(stringIdent)),
            isStatic: true,
            isReadonly: true,
            isOverride: ctx.ancestorInfos?.some(({csn}) => csn.kind) ?? false,
            initialiser: stringIdent(ctx.entity?.kind ?? 'entity')
        })
    }

    /** @type {TypeScriptPrinter['printEnumConst']} */
    printEnumConst(ctx) {
        const { enquote } = require('../components/identifier')
        const entries = ctx.kvs.map(([k, v]) => `${enquote(k)}: ${v}`).join(', ')
        return `${ctx.isExported ? 'export ' : ''}const ${printIdentifier(ctx.name)} = { ${entries} } as const;`
    }

    /** @type {TypeScriptPrinter['printEvent']} */
    printEvent({entityName, body}) {
        const kindMember = createMember({
            name: 'kind',
            type: stringIdent('event'),
            isStatic: true,
            isReadonly: true,
            isDeclare: false,
            isOverride: false,
        })
        const { plain, scope } = new Identifier(entityName)
        const classLines = [
            this.printSingleLineComment('event'),
            `export declare class ${printIdentifier(plain)} {`,
            ...indent([kindMember, ...body.parts], 2),
            '}'
        ]
        // CDS allows dotted event names (`event X.Y`), producing a service-relative name like
        // `Something.Created`. Wrapping the class in `namespace Something { ... }` avoids duplicate
        // top-level identifiers when multiple entities each carry the same leaf name (e.g., `Created`).
        return scope.toReversed().reduce(
            (inner, ns) => [`export namespace ${printIdentifier(ns)} {`, ...indent(inner, 2), '}'],
            classLines
        )
    }
}

// for printing .d.ts files (--output_dts_files true)
class DeclarationPrinter extends TypeScriptPrinter {
    getActionModifiers () {
        return [ 'readonly' ]
    }

    /** @type {TypeScriptPrinter['printAspectFunction']} */
    printAspectFunction (ctx) {
        const modifiers = ctx.isInNamespace ? 'export' : 'export declare'
        return [
            `${modifiers} function ${printIdentifier(ctx.aspectFunctionName)}<TBase extends new (...args: any[]) => object>(Base: TBase): {`,
            ...indent(ctx.body, 2),
            '};'
        ]
    }

    /** @type {TypeScriptPrinter['printAspect']} */
    printAspect(ctx) {
        const instanceType = (ctx.ancestorInfos ?? [])
            .toReversed()
            .reduce(
                (inner, ancestor) => `ReturnType<typeof ${asAspectFnIdentifier({info: ancestor, wrapper: ctx.identAspect ?? (n => `_${n}Aspect`), relative: ctx.filePath})}<${inner}>>`,
                'TBase'
            )
        return [
            'new (...args: any[]): {',
            ...indent(ctx.properties?.parts ?? [], 2),
            `} & InstanceType<${instanceType}>`,
            ...indent(ctx.staticMembers?.parts ?? [], 2),
            ...indent(ctx.keysElementsActions?.parts ?? [], 2),
        ]
    }

    /** @type {TypeScriptPrinter['printKindProperty']} */
    printKindProperty(ctx) {
        // In declaration signatures, static nature is expressed by structural position
        // not by the 'static' keyword
        return createMember({
            name: 'kind',
            type: stringIdent(ctx.entity?.kind ?? 'entity'),
            isStatic: false,
            isReadonly: true,
            isDeclare: false,
        })
    }

    /** @type {TypeScriptPrinter['printEnumConst']} */
    printEnumConst(ctx) {
        const { enquote } = require('../components/identifier')
        const entries = ctx.kvs.map(([k, v]) => `${enquote(k)}: ${v}`).join(',\n  ')
        return `${ctx.isExported ? 'export ' : ''}const ${printIdentifier(ctx.name)}: {\n  ${entries},\n}`
    }

    /** @type {TypeScriptPrinter['printEvent']} */
    printEvent({entityName, body}) {
        const kindMember = createMember({
            name: 'kind',
            type: stringIdent('event'),
            isStatic: true,
            isReadonly: true,
            isDeclare: false,
        })
        const { plain, scope } = new Identifier(entityName)
        const classLines = [
            this.printSingleLineComment('event'),
            `export declare class ${printIdentifier(plain)} {`,
            ...indent([kindMember, ...body.parts], 2),
            '}'
        ]
        // CDS allows dotted event names (`event X.Y`), producing a service-relative name like
        // `Something.Created`. Wrapping the class in `namespace Something { ... }` avoids duplicate
        // top-level identifiers when multiple entities each carry the same leaf name (e.g., `Created`).
        return scope.toReversed().reduce(
            (inner, ns) => [`export namespace ${printIdentifier(ns)} {`, ...indent(inner, 2), '}'],
            classLines
        )
    }
}

/** @typedef {TypeScriptPrinter} Printer */

module.exports = {
    ImplementationPrinter,
    DeclarationPrinter
}
