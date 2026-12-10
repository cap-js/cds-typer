'use strict'

const util = require('../util')
// eslint-disable-next-line no-unused-vars
const { Buffer, SourceFile, Path, Library } = require('../file')
const { deepRequire, toManyAssociation, toOneAssociation, arrayOf, compositionOfMany, compositionOfOne, key } = require('../printers/wrappers')
const { StructuredInlineDeclarationResolver } = require('../components/inline')
const { isInlineEnumType, propertyToInlineEnumName } = require('../components/enum')
const { isReferenceType } = require('../components/reference')
const { isEntity, getMaxCardinality, isExternal, lookUpRefType, getViewTarget, getProjectionTarget, getRefName } = require('../csn')
const { getBaseDefinitions } = require('../components/basedefs')
const { BuiltinResolver } = require('./builtin')
const { LOG } = require('../logging')
const { last, Identifier } = require('../components/identifier')
const { configuration } = require('../config')

const baseDefinitions = getBaseDefinitions()
const MAX_TRANSITIVE_RESOLUTION_STEPS = 10

/** @typedef {import('../visitor').Visitor} Visitor */
/** @typedef {import('../typedefs').resolver.CSN} CSN */
/** @typedef {import('../typedefs').resolver.EntityCSN} EntityCSN */
/** @typedef {import('../typedefs').resolver.TypeResolveInfo} TypeResolveInfo */
/** @typedef {import('../typedefs').resolver.TypeResolveOptions} TypeResolveOptions */
/** @typedef {import('../typedefs').visitor.Inflection} Inflection */
/** @typedef {{typeName: string, typeInfo: TypeResolveInfo & { inflection: Inflection }}} ResolveAndRequireInfo */

class Resolver {
    get csn() { return this.visitor.csn }

    /** @param {Visitor} visitor - the visitor */
    constructor(visitor) {
        /** @type {Visitor} */
        this.visitor = visitor

        /** @type {BuiltinResolver} */
        this.builtinResolver = new BuiltinResolver({ IEEE754Compatible: configuration.IEEE754Compatible, legacyBinaryTypes: configuration.legacyBinaryTypes })

        /** @type {Library[]} */
        this.libraries = [new Library(require.resolve('../../library/cds.hana.ts'))]

        /**
         * @type {StructuredInlineDeclarationResolver}
         * needed for inline declarations
         */
        this.structuredInlineResolver = new StructuredInlineDeclarationResolver(this.visitor)
    }

    /**
     * @param {string} fq - fully qualified name of the entity
     * @returns {boolean} true, iff the entity exists in the CSN (excluding builtins, see {@link isPartOfModel})
     */
    existsInCsn(fq) {
        return Boolean(this.csn.definitions[fq])
    }

    /**
     * @param {string} fq - fully qualified name of the entity or builtin
     * @returns {boolean} true, iff the entity exists in the CSN or is identified as a builtin
     */
    isPartOfModel(fq) {
        return this.existsInCsn(fq) || Boolean(this.builtinResolver.resolveBuiltin(fq))
    }

    /**
     * @param {EntityCSN} type - a CSN type
     * @returns {boolean} whether the type is configured to be optional
     */
    isOptional(type) {
        return type.items ? !type.items.notNull : !type.notNull
    }

    /**
     * @param {EntityCSN} type - a CSN type
     * @returns {boolean} whether the type has the `@mandatory` annotation
     */
    isMandatory(type) {
        return type['@mandatory'] === true
    }

    /**
     * Returns all libraries that have been referenced at least once.
     * @returns {Library[]}
     */
    getUsedLibraries() {
        return this.libraries.filter(l => l.referenced)
    }

    /**
     * Conveniently combines resolveNamespace and trimNamespace
     * to end up with both the resolved Path of the namespace,
     * and the clean name of the class.
     * @param {string} fq - the fully qualified name of an entity.
     * @returns {import('../typedefs').resolver.Untangled} untangled qualifier
     */
    untangle(fq) {
        const builtin = this.builtinResolver.resolveBuiltin(fq)
        if (builtin) return { namespace: new Path([]), name: builtin, property: [], scope: [] }

        // FIXME: if fq points to a service definition, ns will be the same as nameAndProperty
        // this currently isn't a problem as we only use the its name, but should be addressed at some point
        const ns = this.resolveNamespace(fq)
        const nameAndProperty = this.trimNamespace(fq)
        const property = this.findPropertyAccess(fq)
        const nameParts = (property.length
            ? nameAndProperty.slice(0, -(property.join('').length + property.length)) // +1 for each dot
            : nameAndProperty
        ).split('.')//.at(-1)  // nested entities would return Foo.Bar, so we only take the last part to get the actual entity name
        return {
            namespace: new Path(ns.split('.')),
            scope: nameParts.slice(0, -1),
            name: nameParts.at(-1) ?? nameAndProperty,
            property
        }
    }

    /**
     * Convenience method to shave off the namespace of a fully qualified path.
     * More specifically, only the parts (reading from right to left) that are of
     * kind "entity" or something similar are retained.
     * a.b.c.Foo -> Foo
     * Bar -> Bar
     * sap.cap.Book.text -> Book.text (assuming Book and text are both of kind "entity")
     * @param {string} p - path
     * @returns {string} the entity name without leading namespace.
     */
    trimNamespace(p) {
        const parts = p.split('.')
        if (parts.length <= 1) return p

        // start on right side, go up while we have an entity at hand
        // we cant start on left side, as that clashes with undefined entities like "sap"
        const defs = this.csn.definitions
        let qualifier = parts.join('.')
        while (defs[qualifier] && ['entity', 'type', 'aspect', 'event'].includes(defs[qualifier].kind ?? '')) {
            parts.pop()
            qualifier = parts.join('.')
        }

        return qualifier ? p.substring(qualifier.length + 1) : p
    }

    /**
     * From a fully qualified path, finds the parts that are property accesses.
     * This are specifically used in CDS' `typeof` syntax, where a property can
     * refer to another entity's property type.
     * @param {string} p - path
     * @example
     * ```
     * namespace namespace;
     * entity Entity {
     *   x: Composition of { y: Composition of z: { a: Integer }}
     * }
     *
     * // somewhere else
     * entity Foo {
     *   x: namespace.Entity.x.y.z;
     * }
     * ```
     * @example
     * ```js
     * findPropertyAccess('namespace') // []
     * findPropertyAccess('namespace.Entity') // []
     * findPropertyAccess('namespace.Entity.x') // ['x']
     * findPropertyAccess('namespace.Entity.x.y.z') // ['x', 'y', 'z']
     * ```
     */
    findPropertyAccess(p) {
        const parts = p.split('.')
        if (parts.length <= 1) return []

        /**
         * @param {string} property - the property to check
         * @param {import('../typedefs').resolver.EntityCSN} entity - the entity to check the property against
         */
        const isPropertyOf = (property, entity) => property && Object.hasOwn(entity?.elements ?? {}, property)

        const defs = this.visitor.csn.definitions

        // check if name is already an entity, then we do not have a property access, but a nested entity
        if (defs[p]?.kind === 'entity') return []

        // assume parts to contain [Namespace, Service, Entity1, Entity2, Entity3, property1, property2]
        let qualifier = /** @type {string} */ (parts.shift())
        // find first entity from left (Entity1)
        while ((!defs[qualifier] || !isEntity(defs[qualifier])) && parts.length) {
            qualifier += `.${parts.shift()}`
        }
        // skip forward to the last entity from left (Entity3), assuming that there is no name conflict between entities and properties
        // i.e.: if there is a property "Entity2" in the entity Entity1, this will instead [Entity2, Entity3, property1, property2] as property access
        while (!isPropertyOf(parts[0], defs[qualifier]) && isEntity(defs[qualifier + `.${parts[0]}`])) {
            qualifier += `.${parts.shift()}`
        }
        // assuming Entity3 _does_ own a property "property1", return [property1, property2]
        const propertyAccess = isPropertyOf(parts[0], defs[qualifier]) ? parts : []
        return propertyAccess
    }

    /**
     * Generates singular and plural inflection for the passed type.
     * Several cases are covered here:
     * - explicit annotation by the user in the CSN
     * - implicitly derived inflection based on simple grammar rules
     * - collisions between singular and plural name (resolved by appending a '_' suffix)
     * - type definitions, which are not inflected
     * - inline type definitions, which don't really have a linguistic plural,
     *   but need to expressed as array type to be consumable by the likes of Composition.of.many<T>
     * @param {import('./resolver').TypeResolveInfo} typeInfo - information about the type gathered so far.
     * @param {string | import('../file').Path} [namespace] - namespace the type occurs in. If passed, will be shaved off from the name
     * @returns {Inflection}
     */
    inflect(typeInfo, namespace) {
        // TODO: handle builtins here as well?
        // guard: types don't get inflected
        if (typeInfo.csn?.kind === 'type') {
            const plainName = typeInfo.plainName ?? typeInfo.csn.name
            return {
                singular: new Identifier(plainName),
                plural: new Identifier(arrayOf(plainName)),
                typeName: plainName
            }
        }

        if (namespace instanceof Path) {
            namespace = namespace.asNamespace()
        }

        let typeName = ''
        let singular
        let plural

        if (typeInfo.isInlineDeclaration) {
            // if we detected an inline declaration, we take a quick detour via an InlineDeclarationResolver
            // to rectify the typeName (which would be just '{' elsewise).
            // The correct typename in string form is required in stringifyLambda(...)
            // Note that whenever the typeName is relevant, it is assumed to be in structured form
            // (i.e. a struct), so we always use a StructuredInlineDeclarationResolver here, regardless of
            // what is configured for nested declarations in the visitor.
            // FIXME: in most other places where we have an inline declaration, we actually don't need the typeName.
            // If stringifyLambda(...) is the only place where we need this, we should have stringifyLambda call this
            // piece of code instead to reduce overhead.

            // If the inline type has a structuredType, print it properly.
            // Otherwise, just use the type string directly (e.g., '{}' for empty inline types)
            if (typeInfo.structuredType) {
                const into = new Buffer()
                // For action/function return types, the inline type itself should not have | null appended
                // Nullability is handled at the action level, not within the inline type
                const typeInfoWithNotNull = { ...typeInfo, isNotNull: true }
                this.structuredInlineResolver.printInlineType({
                    fq: '',
                    type: { typeInfo: typeInfoWithNotNull, typeName: '' },
                    buffer: into,
                    statementEnd: '',
                    modifiers: []  // No modifiers for inline types in type positions (function params/returns)
                })
                // Join with space instead of newline for inline types so they can be used in type parameters
                typeName = into.join(' ')
            } else {
                // No structured type (e.g., empty inline declaration like `element.type === undefined`)
                // Just use the type string directly
                typeName = typeInfo.type ?? '{}'
            }
            singular = typeName
            // For inline types, plural is the same as singular - the wrapper (Composition.of.many, etc.)
            // handles the array semantics, so we don't need to wrap in Array<> here
            plural = typeName
            // Create Identifier instances for inline types to maintain API consistency
            // We mark them as "already normalized" to prevent the Identifier constructor from
            // parsing dots or attempting normalization on TypeScript type literal strings
            // By passing a fake 'from' object with the same plain value, we ensure:
            // - .normalised returns the same instance (no further normalization)
            // - .isChangedFromNormalisation returns false
            // - Dot-parsing is skipped (scope is explicitly provided as [])
            const createInlineIdentifier = (/** @type {string} */typeString) => new Identifier(typeString, [], null, true)
            return {
                typeName,
                singular: createInlineIdentifier(singular),
                plural: createInlineIdentifier(plural)
            }
        } else {
            const csn = typeInfo.csn
            if (!csn) throw new Error('Cannot inflect a named type without its CSN definition')
            plural = util.getPluralAnnotation(csn) ?? typeInfo.plainName ?? csn.name
            // remove leading entity name
            if (plural.includes('.')) plural = last(plural)
            singular = util.getSingularAnnotation(csn) ?? util.singular4(csn, true)

            // don't slice off namespace if it isn't part of the inflected name.
            // This happens when the user adds an annotation and singular4 therefore
            // already returns an identifier without namespace. Plural has ns already sliced off.
            if (namespace && singular.startsWith(namespace+'.')) {
                singular = singular.slice(namespace.length + 1)
            }

            if (singular === plural) {
                // same as when creating the entity
                plural += '_'
            }
        }
        if (!singular || !plural) {
            LOG.error(`Singular ('${singular}') or plural ('${plural}') for '${typeName}' is empty.`)
        }

        return { typeName, singular: new Identifier(singular), plural: new Identifier(plural) }
    }

    /**
     * Convenient API to consume resolveType.
     * Internally calls resolveType, determines how it has to be imported,
     * used, etc. relative to file and just returns the name under
     * which it will finally be known within file.
     *
     * For example:
     * model1.cds contains entity Foo
     * model2.cds references Foo
     *
     * calling resolveAndRequire({... Foo}, model2.d.ts) would then:
     * 1. add an import of model1 to model2 with proper path resolution and alias, e.g. "import * as m1 from './model1'"
     * 2. resolve any singular/ plural issues and association/ composition around it
     * 3. return a properly prefixed name to use within model2.d.ts, e.g. "m1.Foo"
     * @param {import('../visitor').EntityCSN} element - the CSN element to resolve the type for.
     * @param {SourceFile} file - source file for context.
     * @param {TypeResolveOptions} [options] - resolver options
     * @returns {ResolveAndRequireInfo} info about the resolved type
     */
    resolveAndRequire(element, file, options) {
        const typeInfo = this.resolveType(element, file, options)
        const cardinality = getMaxCardinality(element)

        /** @type {string|undefined} */
        let typeNamespaceIdent = undefined
        // For inline declarations, we use the plain type string without normalization
        // because it's a TypeScript type literal, not an identifier
        let typeName = typeInfo.isInlineDeclaration
            ? (typeInfo.inflection?.singular.plain ?? typeInfo.type)
            : (typeInfo.inflection?.singular.normalised.plain ?? typeInfo.plainName ?? typeInfo.type)

        // only applies to builtin types, because the association/ composition _themselves_ are the (builtin) types we are checking, not their generic parameter!
        if (typeInfo.isBuiltin === true) {
            // Handle regular arrays (array of Type)
            if (typeInfo.isArray === true && typeInfo.itemsType && element.items) {
                // Array items should not be nullable - the array itself handles nullability
                element.items.notNull = true
                // Recursively resolve the items type. forceInlineStructs must not be propagated here:
                // a named struct used as array item type (e.g. `array of Address`) must always be
                // referenced by name and imported, never flattened into an anonymous inline struct.
                const itemsTypeResolved = this.resolveAndRequire(element.items, file, {...options, forceInlineStructs: false})
                // Use the resolved items type name
                typeName = arrayOf(itemsTypeResolved.typeName)
            } else {
                const [toOne, toMany] =
                    {
                        Association: [toOneAssociation, toManyAssociation],
                        Composition: [compositionOfOne, compositionOfMany],
                        array: [arrayOf, arrayOf]
                    }[element.constructor.name] ?? []

                if (toOne && toMany) {
                /**
                 * Resolve a property from a CSN entity. If it is a reference, leave it as is.
                 * If it is a string, return an object with type set to the string.
                 * @param {Record<string, any>} el - the element to check
                 * @param {string} property - the property to check
                 * @returns {import('../typedefs').resolver.EntityCSN | { type: string }}
                 */
                    const getTarget = (el, property) => typeof el[property] === 'string'
                        ? { type: el[property] }
                        : el[property]

                    /** @type { EntityCSN | { type: string } | undefined } */
                    const target = element.items
                    ?? getTarget(element, 'target')
                    ?? getTarget(element, 'targetAspect')  // Composition of aspects
                    if (!target) {
                        throw new Error(`Could not resolve target of ${element}`)
                    }
                    /** set `notNull = true` to avoid repeated `| not null` TS construction */
                    // @ts-expect-error - yes, we know that notNull is not part of the type in some cases
                    target.notNull = true
                    // @ts-expect-error - yes, target is a valid parameter
                    const targetTypeInfo = this.resolveAndRequire(target, file)
                    if (targetTypeInfo.typeInfo.isDeepRequire === true) {
                    //typeName = cardinality > 1 ? toMany(targetTypeInfo.typeName) : toOne(targetTypeInfo.typeName)
                    //FIXME: do we ned this change as opposed to line above?
                    // For inline declarations, use plain type without normalization but wrap in Array for many cardinality
                        let targetTypeName = targetTypeInfo.typeInfo.isInlineDeclaration
                            ? targetTypeInfo.typeInfo.inflection.singular.plain
                            : targetTypeInfo.typeInfo.inflection.singular.normalised.plain
                        // Inline types need to be wrapped in Array<> for many cardinality since they're struct types
                        if (targetTypeInfo.typeInfo.isInlineDeclaration && cardinality > 1) {
                            targetTypeName = arrayOf(targetTypeName)
                        }
                        typeName = cardinality > 1
                            ? toMany(targetTypeName)
                            : toOne(targetTypeName)
                    } else {
                        let { singular, plural } = targetTypeInfo.typeInfo.inflection
                        // For inline declarations, use plain type without normalization
                        // Note: This code path may be unreachable as inline compositions/associations are
                        // extracted to named classes by the visitor before type resolution occurs.
                        if (targetTypeInfo.typeInfo.isInlineDeclaration) {
                            // For inline struct types, we need to wrap in Array<> for many cardinality
                            let inlineType = singular.plain
                            if (cardinality > 1) {
                                inlineType = arrayOf(inlineType)
                            }
                            typeName = cardinality > 1
                                ? toMany(inlineType)
                                : toOne(this.visitor.isSelfReference(target) ? 'this' : inlineType)
                        } else {
                            typeName = cardinality > 1
                                ? toMany(plural.normalised.scoped)
                                : toOne(this.visitor.isSelfReference(target) ? 'this' : singular.normalised.scoped)
                        }
                        file.addImport(baseDefinitions.path)
                    }
                }
            }
        } else {
            // TODO: this could go into resolve type
            // resolve and maybe generate an import.
            // Inline declarations don't have a corresponding path, etc., so skip those.
            if (typeInfo.isInlineDeclaration === false) {
                if (!typeInfo.path) throw new Error(`Could not resolve the namespace of ${typeName}`)
                const namespace = this.resolveNamespace(typeInfo.path.parts)
                const parent = new Path(namespace.split('.')) //t.path.getParent()
                typeInfo.inflection = this.inflect(typeInfo, namespace)

                // Update typeName to use the normalized identifier
                // This is important for delimited identifiers that get normalized (e.g., "T Y P E" -> "__T_Y_P_E")
                typeName = typeInfo.inflection.singular.normalised.plain

                if (!parent.isCwd(file.path.asDirectory())) {
                    file.addImport(parent)
                    // prepend namespace
                    typeNamespaceIdent = parent.asIdentifier()
                    typeName = [typeNamespaceIdent, typeName].join('.')
                    typeInfo.inflection.singular = new Identifier(typeInfo.inflection.singular.plain, [typeNamespaceIdent])
                    typeInfo.inflection.plural = new Identifier(typeInfo.inflection.plural.plain, [typeNamespaceIdent])
                }

                if (element.type && typeof element.type !== 'string' && element.type.ref?.length > 1) {
                    const members = element.type.ref.slice(1).map(getRefName).filter(name => name !== undefined)
                    const lookup = this.visitor.inlineDeclarationResolver.getTypeLookup(members)
                    // Use normalised.scoped to include namespace prefix (e.g., _.managed instead of managed)
                    typeName = deepRequire(typeInfo.inflection.singular.normalised.scoped, lookup)
                    typeInfo.isDeepRequire = true
                    file.addImport(baseDefinitions.path)
                }
            }
            // FIXME NOW: inline declarations, aka structs go here!

            for (const imp of typeInfo.imports ?? []) {
                if (!imp.isCwd(file.path.asDirectory())) {
                    file.addImport(imp)
                }
            }
        }

        if (typeInfo.isInlineDeclaration === true) {
            typeInfo.inflection = this.inflect(typeInfo)
            typeName ??= typeInfo.inflection.typeName ?? typeInfo.type ?? '{}'

            // Handle inline enums that originate from a different entity's namespace
            // (e.g., foreign keys from associations to entities with inline enum keys)
            // In such cases, we need to import the namespace and prepend the identifier
            const targetEntity = element._targetEntity
            if (targetEntity) {
                let namespace = this.resolveNamespace(targetEntity)
                const parent = new Path(namespace.split('.'))

                // If the target resolves to the current file but is a projection/view,
                // follow the projection to its source so the enum is referenced from
                // the original namespace rather than re-declared in the service file.
                if (parent.isCwd(file.path.asDirectory())) {
                    const targetDef = this.csn.definitions[targetEntity]
                    const sourceRef = targetDef && (getViewTarget(targetDef) ?? getProjectionTarget(targetDef))
                    if (sourceRef) {
                        const sourceNamespace = this.resolveNamespace(sourceRef)
                        const sourcePath = new Path(sourceNamespace.split('.'))
                        if (!sourcePath.isCwd(file.path.asDirectory())) {
                            namespace = sourceNamespace
                        }
                    }
                }

                const resolvedParent = new Path(namespace.split('.'))
                if (!resolvedParent.isCwd(file.path.asDirectory())) {
                    // Add import for the target entity's namespace
                    file.addImport(resolvedParent)
                    const parentNamespaceIdent = resolvedParent.asIdentifier()

                    // Skip if the inline enum resolver (Part 3) already qualified the type
                    // with this namespace prefix to avoid double-prepending.
                    if (!typeName.startsWith(`${parentNamespaceIdent}.`)) {
                        typeName = [parentNamespaceIdent, typeName].filter(Boolean).join('.')
                        typeInfo.inflection.singular = new Identifier(typeInfo.inflection.singular, [parentNamespaceIdent, ...typeInfo.inflection.singular.scope])
                        typeInfo.inflection.plural = new Identifier(typeInfo.inflection.plural, [parentNamespaceIdent, ...typeInfo.inflection.plural.scope])
                    }
                }
            } else {
                // Update typeName from the inflection for inline types
                typeName = typeInfo.inflection.typeName ?? typeName
            }
        }

        // handle typeof (unless it has already been handled above)
        // @ts-expect-error - TS disliked optional chaining of ?.ref on (ref | string), but is valid here
        const target = element.target ?? element.type?.ref?.join('.') ?? element.type
        if (target && !typeInfo.isDeepRequire) {
            const { propertyAccess, scope } = this.visitor.entityRepository.getByFq(target) ?? {}
            if (scope?.length && typeInfo.inflection) {
                let { singular, plural } = typeInfo.inflection
                // remove already added namespace, so the scope is added after the namespace
                // i.e. _common.Book.texts instead of Book._common.texts
                if (typeNamespaceIdent) {
                    if (singular.plain.startsWith(typeNamespaceIdent)) {
                        singular.plain = singular.plain.substring(typeNamespaceIdent.length+1)
                    }
                    if (plural.plain.startsWith(typeNamespaceIdent)) {
                        plural.plain = plural.plain.substring(typeNamespaceIdent.length+1)
                    }
                }
                // update inflections with proper prefix, e.g. Books.text, Books.texts
                typeInfo.inflection = {
                    singular: new Identifier(singular, /** @type {string[]} */([typeNamespaceIdent, ...scope].filter(Boolean))),
                    plural: new Identifier(plural, /** @type {string[]} */([typeNamespaceIdent, ...scope].filter(Boolean)))
                }
            } else if (propertyAccess?.length) {
                const element = target.slice(0, -propertyAccess.join('.').length - 1)
                const access = this.visitor.inlineDeclarationResolver.getTypeLookup(propertyAccess)
                // Get the entity info to determine the proper namespace
                const elementInfo = this.visitor.entityRepository.getByFq(element)
                let elementName
                LOG.debug(`propertyAccess: element=${JSON.stringify(element)}, hasInfo=${!!elementInfo}`)
                if (elementInfo) {
                    // Check if the element is from the same file or needs an import
                    const elementNamespace = this.resolveNamespace(elementInfo.namespace.parts)
                    const elementParent = new Path(elementNamespace.split('.'))
                    const elementInflection = this.inflect({
                        csn: elementInfo.csn,
                        plainName: elementInfo.withoutNamespace
                    }, elementNamespace)

                    LOG.debug(`propertyAccess with info: elementNamespace=${elementNamespace}, file=${file.path.asDirectory()}, isCwd=${elementParent.isCwd(file.path.asDirectory())}`)

                    if (!elementParent.isCwd(file.path.asDirectory())) {
                        // Different file - add import and namespace prefix
                        file.addImport(elementParent)
                        elementName = `${elementParent.asIdentifier()}.${elementInflection.singular.normalised.plain}`
                    } else {
                        // Same file - use normalized name with scope if needed
                        elementName = elementInflection.singular.normalised.plain
                    }
                } else {
                    // Fallback: check if element is in CSN and determine its namespace
                    const elementCsn = this.csn.definitions[element]
                    LOG.debug(`propertyAccess fallback: elementCsn=${!!elementCsn}`)
                    if (elementCsn) {
                        // Element exists in CSN, determine its namespace
                        const elementFqParts = element.split('.')
                        const elementNs = elementFqParts.slice(0, -1).join('.')
                        const currentFileNs = file.path.parts.join('.')

                        LOG.debug(`propertyAccess CSN: elementNs='${elementNs}', currentFileNs='${currentFileNs}'`)

                        if (elementNs !== currentFileNs) {
                            // Different namespace - need prefix
                            const elementParent = new Path(elementNs.split('.').filter(Boolean))
                            file.addImport(elementParent)
                            elementName = `${elementParent.asIdentifier()}.${new Identifier(util.singular4(element)).normalised.plain}`
                        } else {
                            // Same namespace
                            elementName = new Identifier(util.singular4(element)).normalised.plain
                        }
                    } else {
                        // Element not in CSN, just normalize
                        elementName = new Identifier(util.singular4(element)).normalised.plain
                    }
                }
                // singular, as we have to access the property of the entity
                typeName = deepRequire(elementName) + access
                typeInfo.isDeepRequire = true
            }
        }

        // add fallback inflection. Mainly needed for array-of with builtin types.
        // (array-of relies on inflection being present, which is not the case in builtin)
        typeName ??= typeInfo.type ?? typeInfo.plainName ?? '{}'
        typeInfo.inflection ??= {
            singular: new Identifier(typeName),
            plural: new Identifier(typeName)
        }

        if (element.key === true) {
            typeName = key(typeName)
        }

        // FIXME: typeName could probably just become part of typeInfo
        return /** @type {ResolveAndRequireInfo}*/({  // can cast, as we gave an .inflection above
            typeName,
            typeInfo
        })
    }

    /**
     * Resolves the fully qualified name of an entity to its parent entity.
     * resolveParent(a.b.c.D) -> CSN {a.b.c}
     * @param {string} name - fully qualified name of the entity to resolve the parent of.
     * @returns {import('../typedefs').resolver.EntityCSN} the resolved parent CSN.
     */
    resolveParent(name) {
        return this.csn.definitions[name.split('.').slice(0, -1).join('.')]
    }

    /**
     * Resolves a fully qualified identifier to a namespace.
     * In an identifier 'a.b.c.D.E', the namespace is the part of the identifier
     * read from left to right which does not contain a kind 'context' or 'service'.
     * That is, if in the above example 'D' is a context and 'E' is a service,
     * the resulting namespace is 'a.b.c'.
     * @param {string[] | string} pathParts - the distinct parts of the namespace, i.e. ['a','b','c','D','E'] or a single path interspersed with periods
     * @returns {string} the namespace's name, i.e. 'a.b.c'.
     */
    resolveNamespace(pathParts) {
        if (typeof pathParts === 'string') pathParts = pathParts.split('.')
        let result
        while (result === undefined) {
            const path = pathParts.join('.')
            const def = this.csn.definitions[path]
            if (!def) {
                result = path
            } else if (['context', 'service'].includes(def.kind ?? '')) {
                result = path
            } else {
                pathParts = pathParts.slice(0, -1)
            }
        }
        return result
    }

    /**
     * Resolves an element's type to either a builtin or a user defined type.
     * Enriched with additional information for improved printout (see return type).
     * @param {import('../typedefs').resolver.EntityCSN | TypeResolveInfo} element - the CSN element to resolve the type for.
     * @param {SourceFile} file - source file for context.
     * @param {TypeResolveOptions} [options] - resolver options
     * @returns {TypeResolveInfo} description of the resolved type
     */
    resolveType(element, file, options) {
        // while resolving inline declarations, it can happen that we land here
        // with an already resolved type. In that case, just return the type we have.
        // type guard check purely to satisfy return statement
        /**
         * @param {unknown} e - the element to check
         * @returns {e is TypeResolveInfo}
         */
        const isBuiltin = e => Object.hasOwn(e ?? {}, 'isBuiltin')
        if (isBuiltin(element)) return element

        const cardinality = getMaxCardinality(element)

        // FIXME while it may be tempting to add the missing plainName here, we do have "typename ?? ..."
        // expressions which will then fail. We should instead use a more reliable way to determine plainName later on.
        /** @type {TypeResolveInfo} */
        const result = {
            isBuiltin: false, // will be rectified in the corresponding handlers, if needed
            isInlineDeclaration: false,
            isForeignKeyReference: false,
            isArray: false,
            isNotNull: element?.isRefNotNull !== undefined
                ? element?.isRefNotNull
                : element?.key || element?.notNull || cardinality > 1,
        }

        // parameters with @mandatory are always not null
        // as of today, it is not clear if this also applies to other fields annotated with @mandatory.
        result.isNotNull ||= element.kind === 'param' && this.isMandatory(element)


        if (element?.type === undefined && !element?.items) {
            // "fallback" type "empty object". May be overriden via #resolveInlineDeclarationType
            // later on with an inline declaration
            // NOTE: Arrays have no type property, only items, so we exclude them here
            result.type = '{}'
            result.isInlineDeclaration = true
        } else if (!isReferenceType(element) && isInlineEnumType(element, this.csn)) {
            // element.parent is only set if the enum is attached to an entity's property.
            // If it is missing then we are dealing with an inline parameter type of an action.
            // Edge case: element.parent is set, but no .name property is attached. This happens
            // for inline enums inside types:
            // ```cds
            // type T {
            //   x : String enum { ... };  // no element.name for x
            // }
            // ```
            // In that case, we currently resolve to the more general type (cds.String, here)
            if (element.parent?.name) {
                result.isInlineDeclaration = true
                // we use the singular as the initial declaration of these enums takes place
                // while defining the singular class. Which therefore uses the singular over the plural name.
                // Normalize both entity and property names to handle delimited identifiers.
                // When the entity is scoped (e.g. Status.texts), prefix with the scope so the reference
                // matches the top-level exported name produced by addInlineEnum (e.g. Status_text_code).
                const parentInfo = this.visitor.entityRepository.getByFq(element.parent.name)
                const singularName = util.singular4(element.parent, true)
                const scopedName = parentInfo?.scope?.length
                    ? [...parentInfo.scope, singularName].join('_')
                    : singularName
                const cleanEntityName = new Identifier(scopedName).normalised.plain
                const cleanPropertyName = new Identifier(element.name).normalised.plain
                const enumName = propertyToInlineEnumName(cleanEntityName, cleanPropertyName)
                result.type = enumName
                result.plainName = enumName

                // When the parent entity is a projection of an entity from a different namespace,
                // the enum is declared in the source namespace — qualify the reference accordingly.
                // When the parent is a plain type/entity defined in a different namespace (not a projection),
                // similarly qualify the reference so the companion types are imported and properly namespaced.
                const parentDef = element.parent.name ? this.csn.definitions[element.parent.name] : undefined
                const sourceRef = parentDef && (getViewTarget(parentDef) ?? getProjectionTarget(parentDef))
                if (sourceRef) {
                    const sourceNamespace = this.resolveNamespace(sourceRef)
                    const sourcePath = new Path(sourceNamespace.split('.'))
                    if (!sourcePath.isCwd(file.path.asDirectory())) {
                        file.addImport(sourcePath)
                        const sourceIdent = sourcePath.asIdentifier()
                        result.type = `${sourceIdent}.${enumName}`
                        result.plainName = `${sourceIdent}.${enumName}`
                    }
                } else {
                    const parentNamespace = this.resolveNamespace(element.parent.name)
                    if (parentNamespace) {
                        const parentPath = new Path(parentNamespace.split('.'))
                        if (!parentPath.isCwd(file.path.asDirectory())) {
                            file.addImport(parentPath)
                            const parentIdent = parentPath.asIdentifier()
                            result.type = `${parentIdent}.${enumName}`
                            result.plainName = `${parentIdent}.${enumName}`
                        }
                    }
                }
            } else {
                // FIXME: this is the case where users have arrays of enums as action parameter type.
                // Instead of building the proper type (e.g. `'A' | 'B' | ...`, we are instead building
                // the encasing type (e.g. `string` here)
                // We should instead aim for a proper type, i.e.
                // this.#resolveInlineDeclarationType(element.enum, result, file)
                // or
                // stringifyEnumType(csnToEnumPairs(element))
                this.resolveTypeName(/** @type {string} */ (element.type), result)
            }
        } else if (element?.type !== undefined) {
            // Only resolve the type if it exists (not an array or empty inline declaration)
            this.resolvePotentialReferenceType(element.type, result, file)
        }

        // objects and arrays
        if (element?.items) {
            result.isArray = true
            // TODO: re-implement this line once {element.notNull} will be provided for array-like elements
            result.isNotNull = true
            result.isBuiltin = true
            result.itemsType = this.resolveType(element.items, file)
            //delete element.items
        } else if (!result.isBuiltin && !isExternal(element) && element?.elements && (options?.forceInlineStructs || !element?.type)) {
            // explicitly skip named type definitions, which have elements too, but should not be considered inline declarations
            // if the resolver option `forceInlineStructs` is `true`, named types in elements will be converted to inline
            // Skipping isBuiltin will skip cds.Map, which has elements
            // Skipping isExternal will skip @cds.external entities, which have elements as well
            this.#resolveInlineDeclarationType(element.elements, result, file, options)
        }

        if (result.isBuiltin === false && result.isInlineDeclaration === false && !result.plainName) {
            LOG.warn(`Plain name is empty for ${element?.type ?? '<empty>'}. This will probably cause issues.`)
        }
        return result
    }

    /**
     * Resolves an inline declaration of a type.
     * We can encounter declarations like:
     *
     * ```
     * record : array of {
     * column : String;
     * data   : String;
     * }
     * ```
     *
     * These have to be resolved to a new type.
     * @param {{ [key: string]: EntityCSN }} items - the properties of the inline declaration.
     * @param {TypeResolveInfo} into - {@link resolveType}
     * @param {SourceFile} relativeTo - the sourcefile in which we have found the reference to the type.
     * @param {TypeResolveOptions} [options] - resolver options
     *  This is important to correctly detect when a field in the inline declaration is referencing
     *  types from the CWD. In that case, we will not add an import for that type and not add a namespace-prefix.
     */
    #resolveInlineDeclarationType(items, into, relativeTo, options) {
        return this.visitor.inlineDeclarationResolver.resolveInlineDeclaration(items, into, relativeTo, options)
    }

    /**
     * Attempts to resolve a type that could reference another type.
     * @param {?} val - the value
     * @param {TypeResolveInfo} into - see resolveType()
     * @param {SourceFile} file - only needed as we may call #resolveInlineDeclarationType from here. Will be expelled at some point.
     */
    resolvePotentialReferenceType(val, into, file) {
        if (val.elements) {
            this.#resolveInlineDeclarationType(val, into, file) // FIXME INDENT!
        } else if (val.constructor === Object && 'ref' in val) {
            this.resolveTypeName(val.ref[0], into)
            into.isForeignKeyReference = true
        } else {
            // val is string
            this.resolveTypeName(val, into)
        }
    }

    /**
     * Attempts to resolve a string to a type.
     * String is supposed to refer to either a builtin type
     * or any type defined in CSN.
     * @param {Identifier | string} t - fully qualified type, like cds.String, or a.b.c.d.Foo
     * @param {TypeResolveInfo} [into] - optional dictionary to fill by reference, see resolveType()
     * @returns {ReturnType<Resolver['resolveType']>}
     */
    resolveTypeName(t, into) {
        if (typeof t !== 'string') t = t.plain
        const result = into ?? /** @type {TypeResolveInfo} */({})
        const path = t.split('.')
        const builtin = this.builtinResolver.resolveBuiltin(path)
        if (builtin === undefined) {
            // looks like builtin, but isn't
            throw new Error(`Can not resolve apparent builtin type '${t}' to any CDS type.`)
        } else if (builtin !== false) {
            // builtin
            result.type = builtin
            result.isBuiltin = true
        } else if (t in this.csn.definitions) {
            // user-defined type
            result.type = this.trimNamespace(util.singular4(this.csn.definitions[t])) //(path[path.length - 1])
            result.isBuiltin = false
            result.path = new Path(path) // FIXME: relative to current file
            result.csn = this.csn.definitions[t]
            result.plainName = this.trimNamespace(t)
        } else if (t === '$self') {
            result.type = 'this'
            result.isBuiltin = true
            result.plainName = 'this'
        } else {
            // type offered by some library
            const lib = this.libraries.find(lib => lib.offers(t))
            if (lib) {
                // only use the last name of the (fully qualified) type name in this case.
                // We can not use trimNamespace, as that actually does a semantic lookup within the CSN.
                // But entities that are found in libraries are not part of that CSN and have therefore be
                // separated from their namespace in a more barbarian way.
                // Luckily, this is not an issue, as libraries are supposed to be flat. So we can assume the
                // last portion of the type to refer to the entity.
                // We use this plain name as type name because consider:
                //
                // ```cds
                // entity Book { title: hana.VARCHAR }
                // ```
                //
                // ```ts
                // import * as _cds_hana from '../../cds/hana'
                // class Book { title: _cds_hana.cds.hana.VARCHAR }  // <- how it would be without discarding the namespace
                // class Book { title: _cds_hana.VARCHAR } // <- how we want it to look
                // ```
                const plain = last(t)
                lib.referenced = true
                result.type = plain
                result.isBuiltin = false
                result.path = lib.path
                result.csn = { name: t }
                result.plainName = plain
            } else {
                throw new Error(`Can not resolve '${t}' to any builtin, library-, or user defined type.`)
            }
        }

        return result
    }

    /**
     * multi-level resolution does not contain a .ref property:
     * ```cds
     * entity A {
     *   x: enum ...
     * }
     * entity B {
     *   x: A:x
     * }
     * entity C {
     *   x: B:x
     * }
     * ```
     * results in `B.x` having `{ ref: [A,x] }`, but `C.x` only has a string `'A.x'` as type.
     * So we have to do yet another round of resolution on this string.
     * We attempt to follow this chain for `MAX_TRANSITIVE_RESOLUTION_STEPS` tops,
     * but we could finish earlier, when the type is a primitive ("string"), which
     * then jumps to the catch {} to leave e.resolvedType at the last resolvable type.
     * @param {import('@sap/cds').ref['ref']} ref - the type reference to resolve transitively
     */
    resolveTransitive (ref) {
        const path = ref.map(getRefName).filter(name => name !== undefined)
        let resolvedType = /** @type {string} */(lookUpRefType(this.csn, path)?.type)
        try {
            for (let i = 0; i < MAX_TRANSITIVE_RESOLUTION_STEPS; i++) {
                const { csn } = this.resolveTypeName(resolvedType)
                if (typeof csn?.type !== 'string') break
                resolvedType = csn.type
            }
        } catch { /* ignore */ }
        return resolvedType
    }
}

module.exports = { Resolver }