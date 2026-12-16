'use strict'

const { propagateForeignKeys, propagateInflectionAnnotations, collectDraftEnabledEntities, isDraftEnabled, isType, getMaxCardinality, isViewOrProjection, isEnum, isEntity, isAspect, getViewTarget, getProjectionTarget } = require('./csn')
const { CsnTraverser } = require('./traverser')
// eslint-disable-next-line no-unused-vars
const { SourceFile, FileRepository, Buffer, Path } = require('./file')
const { FlatInlineDeclarationResolver, StructuredInlineDeclarationResolver } = require('./components/inline')
const { Resolver } = require('./resolution/resolver')
const { LOG } = require('./logging')
const { docify, promiseOf, unionOf, intersectionOf, brandedType } = require('./printers/wrappers')
const { csnToEnumPairs, propertyToInlineEnumName, isInlineEnumType } = require('./components/enum')
const { isReferenceType } = require('./components/reference')
const { getBaseDefinitions } = require('./components/basedefs')
const { EntityRepository, hasAncestralNamingCollision } = require('./resolution/entity')
const { last, Identifier } = require('./components/identifier')
const { getPropertyModifiers } = require('./components/property')
const { configuration } = require('./config')
const { createMember } = require('./components/class')
const { overrideNameProperty } = require('./printers/javascript')
const { DeclarationPrinter, ImplementationPrinter } = require('./printers/typescript')
const baseDefinitions = getBaseDefinitions()

/**
 * Draft fields that the OData/draft transformation adds to draft-enabled entities and their
 * composition children. The set and their types are stable (OData V4 draft spec + CAP draft impl),
 * so we synthesise them instead of running a dedicated `cds.compile.for.odata` pass.
 * @see cds-compiler lib/transform/draft/odata.js
 * @type {Record<string, import('./typedefs').resolver.EntityCSN>}
 */
const DRAFT_FIELDS = {
    IsActiveEntity: { type: 'cds.Boolean', key: true, kind: 'element', name: 'IsActiveEntity' },
    HasActiveEntity: { type: 'cds.Boolean', notNull: true, kind: 'element', name: 'HasActiveEntity' },
    HasDraftEntity: { type: 'cds.Boolean', notNull: true, kind: 'element', name: 'HasDraftEntity' },
    DraftAdministrativeData_DraftUUID: { type: 'cds.UUID', kind: 'element', name: 'DraftAdministrativeData_DraftUUID' },
}

/** @typedef {import('./file').File} File */
/** @typedef {import('./typedefs').visitor.Context} Context */
/** @typedef {import('./typedefs').visitor.Inflection} Inflection */
/** @typedef {import('./typedefs').resolver.CSN} CSN */
/** @typedef {import('./typedefs').resolver.TypeResolveOptions} TypeResolveOptions */
/** @typedef {import('./typedefs').resolver.EntityCSN} EntityCSN */
/** @typedef {import('./typedefs').resolver.EnumCSN} EnumCSN */

class Visitor {
    /**
     * Gathers all files that are supposed to be written to
     * the type directory. Including generated source files,
     * as well as library files.
     * @returns {File[]} a full list of files to be written
     */
    getWriteoutFiles() {
        return [...this.fileRepository.getFiles(), ...this.resolver.getUsedLibraries()]
    }

    /**
     * @param {{xtended: CSN, inferred: CSN}} csn - root CSN
     */
    constructor(csn) {
        propagateForeignKeys(csn.inferred)
        propagateInflectionAnnotations(csn)
        collectDraftEnabledEntities(csn.inferred)

        // xtendend csn not required after this point -> continue with inferred
        this.csn = csn.inferred

        /** @type {Context[]} **/
        this.contexts = []

        /** @type {Resolver} */
        this.resolver = new Resolver(this)

        /** @type {import('./printers/typescript').Printer} */
        this.tsPrinter = configuration.outputDTsFiles
            ? new DeclarationPrinter(this)
            : new ImplementationPrinter(this)

        /** @type {EntityRepository} */
        this.entityRepository = new EntityRepository(this.resolver)

        /** @type {FileRepository} */
        this.fileRepository = new FileRepository(this.tsPrinter)
        this.fileRepository.add(baseDefinitions.path.asNamespace(), baseDefinitions)
        this.inlineDeclarationResolver =
            configuration.inlineDeclarations === 'structured'
                ? new StructuredInlineDeclarationResolver(this)
                : new FlatInlineDeclarationResolver(this)

        this.#traverse()
    }

    /**
     * Traverses all definitions in the CSN model and dispatches to the appropriate print methods.
     */
    #traverse() {
        new CsnTraverser(this.csn)
            .on('entity', (fq, entity) => this.#printEntity(fq, entity))
            .on('operation', (fq, operation) => this.#printOperation(fq, operation))
            .on('aspect', (fq, aspect) => this.#printAspect(fq, aspect))
            .on('type', (fq, type) => this.#handleType(fq, type))
            .on('event', (fq, event) => this.#printEvent(fq, event))
            .on('service', (fq, service) => this.#printService(fq, service))
            .visitDefinitions()
    }

    /**
     * Handles type definitions, dispatching to appropriate handlers.
     * Types with elements are treated like entities.
     * @param {string} fq - fully qualified name of the type
     * @param {EntityCSN} type - CSN data for the type
     */
    #handleType(fq, type) {
        if (type.elements) {
            this.#printEntity(fq, type)
        } else {
            this.#printType(fq, type)
        }
    }

    /**
     * Retrieves all the keys from an entity.
     * That is: all keys that are present in both inferred, as well as xtended flavour.
     * @param {string} fq - fully qualified name of the entity
     * @returns {[string, object][]} array of key name and key element pairs
     */
    #keys(fq) {
        return Object.entries({
            ...this.csn.definitions[fq]?.keys ?? {}
        })
    }

    /**
     * Transforms an entity or CDS aspect into a JS aspect (aka mixin).
     * That is, for an element A we get:
     * - the function A(B) to mix the aspect into another class B
     * - the const AXtended which represents the entity A with all of its aspects mixed in (this const is not exported)
     * - the type A to use for external typing and is derived from AXtended.
     * @param {Identifier | string} fq - the name of the entity
     * @param {EntityCSN} entity - the pointer into the CSN to extract the elements from
     * @param {Buffer} buffer - the buffer to write the resulting definitions into
     * @param {{cleanName?: string, isNormalised?: boolean, originalName?: string | null}} options - additional options
     */
    #aspectify(fq, entity, buffer, options = {}) {
        if (typeof fq !== 'string') fq = fq.plain
        const info = this.entityRepository.getByFqOrThrow(fq)
        const clean = new Identifier(options?.cleanName ?? info.withoutNamespace).plain
        const { namespace } = info
        const file = this.fileRepository.getNamespaceFile(namespace)
        const { isNormalised = false, originalName = null } = options
        /** @param {string} name - the name */
        const identAspect = name => `_${name}Aspect`
        // remove the ancestry of projections/ views.
        // They explicitly define their properties.
        // But at the same time they also carry their .includes clause, which can
        // clash when the user aliases a selected property with the name of
        // a properties of the entities they project on:
        // entity foo as SELECT bar.baz AS ID FROM bar
        // will produce an error if bar also has a property ID which now clashes with foo.ID
        // WARNING: annotations from entities without properties should actually be propagated this way!
        // So once we start caring about annotations, we have to revisit this part.
        /** @type {import('./typedefs').resolver.EntityInfo[]} */
        const ancestorInfos = ((!isViewOrProjection(entity) ? entity.includes : []) ?? [])
            .map(ancestor => {
                const info = this.entityRepository.getByFq(ancestor)
                if (!info) throw new Error(`could not resolve ancestor ${ancestor} for ${fq}`)
                file.addImport(info.namespace)
                return info
            })

        // Check if the aspect function name would collide with an ancestor's aspect function name
        // This can happen in nested namespaces where the entity has the same @singular as its ancestor
        const aspectFunctionName = hasAncestralNamingCollision(ancestorInfos, clean) ? identAspect(new Identifier(info.entityName).normalised.plain) : identAspect(clean)

        const inheritedElements = !isViewOrProjection(entity) && !configuration.outputDTsFiles ? info.inheritedElements : null
        this.contexts.push({ entity: new Identifier(fq) })

        // CLASS ASPECT
        const memberBuffer = buffer.createSubBuffer()
        const staticMembersBuffer = buffer.createSubBuffer()
        /** @type {import('./typedefs').resolver.EnumCSN[]} */
        const enums = []
        /** @type {TypeResolveOptions} */
        const resolverOptions = { forceInlineStructs: (isEntity(entity) || isAspect(entity)) && configuration.inlineDeclarations === 'flat'}

        for (let [ename, element] of Object.entries(entity.elements ?? [])) {
            const isInherited = inheritedElements?.has(ename)
            if (!isInherited) {
                this.visitElement({name: ename, element, file, buffer: memberBuffer, resolverOptions})

                // make foreign keys explicit
                if (element.target) {
                    // lookup in cds.definitions can fail for inline structs.
                    // We don't really have to care for this case, as keys from such structs are _not_ propagated to
                    // the containing entity.
                    for (const [kname, originalKeyElement] of this.#keys(element.target)) {
                        if (getMaxCardinality(element) === 1 && typeof element.on !== 'object') {  // FIXME: kelement?
                            const foreignKey = `${ename}_${kname}`
                            if (entity.elements && Object.hasOwn(entity.elements, foreignKey)) {
                                LOG.error(`Attempting to generate a foreign key reference called '${foreignKey}' in type definition for entity ${fq}. But a property of that name is already defined explicitly. Consider renaming that property.`)
                            } else {
                                const kelement = Object.assign(Object.create(originalKeyElement), {
                                    isRefNotNull: !!element.notNull || !!element.key,
                                    key: element.key,
                                    _targetEntity: element.target  // Track the target entity for inline enum resolution
                                })
                                this.visitElement({name: foreignKey, element: kelement, file, buffer: memberBuffer, resolverOptions})
                            }
                        }
                    }
                }
            }

            // store inline enums for later handling, as they have to go into one common "static elements" wrapper.
            // Inherited elements are still collected here so the concrete entity's JS export gets the enum assignment
            // even when the TS class member is inherited (and therefore skipped above).
            if (isInlineEnumType(element, this.csn)) {
                enums.push(element)
            }
        }

        if (isDraftEnabled(fq)) {
            // The OData/draft transformation adds a fixed set of draft fields to draft-enabled entities
            // and their composition children. Rather than running a full `cds.compile.for.odata` pass just
            // to read them back out, we synthesise them directly: the set and their types are stable (defined
            // by the OData V4 draft spec and CAP's draft implementation) and guarded by a runtime test.
            const inferredElements = entity.elements ?? {}
            for (const [ename, element] of Object.entries(DRAFT_FIELDS)) {
                if (Object.hasOwn(inferredElements, ename)) continue
                this.visitElement({name: ename, element, file, buffer: memberBuffer, resolverOptions})
            }
        }

        // For projections of entities from a different namespace, inline enums are already declared
        // in the source namespace file. Compute the source namespace once for the whole entity.
        let enumImportPrefix = ''
        if (enums.length > 0 && isViewOrProjection(entity)) {
            const sourceRef = getViewTarget(entity) ?? getProjectionTarget(entity)
            if (sourceRef) {
                const sourceNamespace = this.resolver.resolveNamespace(sourceRef)
                const sourcePath = new Path(sourceNamespace.split('.'))
                if (!sourcePath.isCwd(file.path.asDirectory())) {
                    file.addImport(sourcePath)
                    enumImportPrefix = sourcePath.asIdentifier()
                }
            }
        }

        for (const e of enums) {
            const eDoc = docify(e.doc)
            // Normalize property name to handle delimited identifiers
            const normalizedPropertyName = new Identifier(e.name).normalised.plain
            // When the entity is scoped (e.g. Status.texts), the enum is exported at top level with a
            // scope prefix to avoid collisions (e.g. Status_text_code vs Urgency_text_code). Match that
            // name here so the typeof reference stays consistent with the exported declaration.
            const enumClean = info.scope?.length ? [...info.scope, clean].join('_') : clean
            const localEnumName = propertyToInlineEnumName(enumClean, normalizedPropertyName)
            // When the entity is a projection from another namespace, reference the enum from there
            // rather than re-declaring it in the current file.
            const enumName = enumImportPrefix ? `${enumImportPrefix}.${localEnumName}` : localEnumName
            staticMembersBuffer.add(eDoc)
            // In .d.ts files, use type annotation instead of initializer
            // Static members in declaration signatures don't use 'declare' or 'static' modifiers
            // The 'static' nature is expressed by the structural position in the type signature
            staticMembersBuffer.add(createMember({
                name: e.name,
                type: configuration.outputDTsFiles ? `typeof ${enumName}` : undefined,
                initialiser: configuration.outputDTsFiles ? undefined : enumName,
                isStatic: !configuration.outputDTsFiles,
                isDeclare: false,
            }))
            if (typeof e?.type !== 'string' && e?.type?.ref) {
                e.resolvedType = this.resolver.resolveTransitive(e.type.ref)
            }
            // Register the enum (for JS output). Skip the TS declaration for projected entities
            // since those enums are declared in the source namespace file.
            // Skip JS registration entirely for pure aspects: they have no runtime JS value,
            // so any `Aspect.prop ??= {...}` line would reference an undefined identifier.
            // The concrete entities that include the aspect will register their own enum assignments.
            file.addInlineEnum({ entityCleanName: clean, entityFqName: fq, propertyName: normalizedPropertyName, kvs: csnToEnumPairs(e, {unwrapVals: true}), buffer: staticMembersBuffer, doc: eDoc, skipTsDeclaration: !!enumImportPrefix, skipJsRegistration: isAspect(entity) })
        }
        if ('kind' in entity) {
            staticMembersBuffer.add(this.tsPrinter.printKindProperty({
                entity,
                ancestorInfos
            }))
        }

        // Build keys, elements, and actions buffer
        const keysElementsActionsBuffer = buffer.createSubBuffer()
        keysElementsActionsBuffer.add(this.tsPrinter.printStaticKeys({clean, ancestors: ancestorInfos, file}))
        keysElementsActionsBuffer.add(this.tsPrinter.printStaticElements({clean}))
        keysElementsActionsBuffer.add(this.tsPrinter.printStaticActions({entity, clean, ancestors: ancestorInfos, file, resolver: this.resolver, inlineDeclarationResolver: this.inlineDeclarationResolver}))

        // Build complete aspect (class or constructor signature)
        const aspectBody = this.tsPrinter.printAspect({
            clean,
            properties: memberBuffer,
            staticMembers: staticMembersBuffer,
            keysElementsActions: keysElementsActionsBuffer,
            ancestorInfos,
            identAspect,
            filePath: file.path,
        })

        // Build complete aspect function with body
        const aspectFunction = this.tsPrinter.printAspectFunction({
            aspectFunctionName,
            isInNamespace: !!buffer.namespace,
            body: aspectBody
        })

        // Add the complete function to the buffer
        buffer.add(aspectFunction)

        // CLASS WITH ADDED ASPECTS
        file.addImport(baseDefinitions.path)
        docify(entity.doc).forEach(d => { buffer.add(d) })

        // Add documentation if the name was normalized
        if (isNormalised && originalName) {
            buffer.add(docify([
                `This class represents "${originalName}" and can be accessed via:`,
                `- Named import: \`import { ${clean} } from '...'\``,
                `- Aliased import: \`import { "${originalName}" as MyAlias } from '...'\`!`
            ]))
        }

        buffer.add(this.tsPrinter.printSingularClass({clean, aspectFunctionName, baseDefinitions, fq}))
        this.contexts.pop()
    }

    /**
     * @param {string} fq - fully qualified name of the entity
     * @param {EntityCSN} entity - the entity to print
     */
    #printEntity(fq, entity) {
        const info = this.entityRepository.getByFqOrThrow(fq)
        const { namespace: ns, entityName: clean, inflection, scope } = info
        const file = this.fileRepository.getNamespaceFile(ns)
        let { singular, plural } = inflection ?? {}

        // trimNamespace does not properly detect scoped entities, like A.B where both A and B are
        // entities. So to see if we would run into a naming collision, we forcefully take the last
        // part of the name, so "A.B" and "A.Bs" just become "B" and "Bs" to be compared.
        if (last(plural?.normalised.plain) === `${last(singular?.normalised.plain ?? '')}_`) {
            LOG.warn(
                `Derived singular and plural forms for '${fq}' are the same. This usually happens when your CDS entities are named following singular flexion. Consider naming your entities in plural or providing '@singular:'/ '@plural:' annotations to have a clear distinction between the two. Plural form will be renamed to '${plural}' to avoid compilation errors within the output.`
            )
        }

        // use non-normalised identifier to facilitate lookup in CSN
        const namespacedSingular = `${ns.asNamespace()}.${singular.plain}`
        // as types are not inflected, their singular will always clash and there is also no plural for them anyway -> skip
        // if the user defined their entities in singular form we would also have a false positive here -> skip
        if (!isType(entity) && namespacedSingular !== fq && namespacedSingular in this.csn.definitions) {
            LOG.error(
                `Derived singular '${singular.plain}' for your entity '${fq}', already exists. The resulting types will be erronous. Consider using '@singular:'/ '@plural:' annotations in your model or move the offending declarations into different namespaces to resolve this collision.`
            )
        }
        file.addClass(singular.normalised.plain, fq)
        file.addClass(plural.normalised.plain, fq)

        const parent = this.resolver.resolveParent(entity.name)
        const buffer = parent && parent.kind === 'entity'
            ? file.getSubNamespace(this.resolver.trimNamespace(parent.name))
            : file.classes

        if (scope?.length > 0) {
            /** @param {string} n - name of entity */
            const scoped = n => [...scope, n].join('.')
            file.addInflection({singular: scoped(singular.normalised.plain), plural: scoped(plural.normalised.plain), original: scoped(clean), isNormalised: singular.normalised.isChangedFromNormalisation})
        } else {
            file.addInflection({singular:singular.normalised.plain, plural: plural.normalised.plain, original: clean, isNormalised: singular.normalised.isChangedFromNormalisation})
        }

        buffer.add(this.tsPrinter.printSingleLineComment(`entity '${singular.scoped}'`))  // identifiers, especially normalised ones, can get really butchered, so this is helpful for debugging

        this.#aspectify(fq, entity, buffer, {
            cleanName: singular.normalised.plain,
            isNormalised: singular.normalised.isChangedFromNormalisation,
            originalName: singular.plain
        })  // FIXME: pass Identifier verbatim?

        // Object.defineProperty is runtime code and not allowed in .d.ts files
        if (!configuration.outputDTsFiles) {
            buffer.add(overrideNameProperty(singular.normalised.plain, entity.name))
            buffer.add(this.tsPrinter.printDefineProperty({target: singular.normalised.plain, property: 'is_singular', value: 'true'}))
        }

        // Add export alias if the name was normalized
        if (singular.normalised.isChangedFromNormalisation) {
            buffer.add(this.tsPrinter.printExportAs(singular.normalised.plain, singular.plain))
        }

        // PLURAL
        // types do not receive a plural
        if (!isType(entity)) {
            this.#printPlural(info, buffer)
        }
        buffer.blankLine()
    }

    /**
     * @param {import('./resolution/entity').Info} info - the entity info
     * @param {import('./file').Buffer} buffer - buffer to write the plural into
     */
    #printPlural(info, buffer) {
        const { fullyQualifiedName: fq, csn: entity, inflection } = info
        const { singular, plural } = inflection

        if (plural.plain.includes('.')) {
            // Foo.text -> namespace Foo { class text { ... }}
            plural.plain = last(plural.plain)
        }

        // Add documentation if the name was normalized
        if (plural.normalised.isChangedFromNormalisation) {
            buffer.add(docify([
                `This class represents the plural form of "${singular.plain}". It is not a type alias to "${singular.plain}[]" but a separate class, which can be used as value (e.g., for CQL functions). It can be accessed via:`,
                `- Named import: \`import { ${plural.normalised.plain} } from '...'\``,
                `- Aliased import: \`import { "${plural.plain}" as MyAlias } from '...'\`!`
            ]))
        }

        buffer.add(docify(entity.doc))
        buffer.add(this.tsPrinter.printPluralClass({fq, inflection}))
        // Object.defineProperty is runtime code and not allowed in .d.ts files
        if (!configuration.outputDTsFiles) {
            buffer.add(overrideNameProperty(plural.normalised.plain, entity.name))
        }

        // Add export alias if the name was normalized
        if (plural.normalised.isChangedFromNormalisation) {
            buffer.add(this.tsPrinter.printExportAs(plural.normalised.plain, plural.plain))
        }
    }

    /**
     * @param {string} fq - fully qualified name of the operation
     * @param {import('./typedefs').resolver.OperationCSN} operation - CSN
     */
    #printOperation(fq, operation) {
        LOG.debug(`Printing operation ${fq}:\n${JSON.stringify(operation, null, 2)}`)
        const { namespace } = this.entityRepository.getByFqOrThrow(fq)
        const file = this.fileRepository.getNamespaceFile(namespace)
        const params = this.tsPrinter.stringifyFunctionParams({params: operation.params, file, resolver: this.resolver, inlineDeclarationResolver: this.inlineDeclarationResolver})
        const { kind } = operation
        const returnType = operation.returns
            ? this.resolver.resolveAndRequire(operation.returns, file)
            : { typeName: 'void', typeInfo: { plainName: 'void', isArray: false, inflection: { singular: new Identifier('void'), plural: new Identifier('void') } } }
        let returns = this.inlineDeclarationResolver.getPropertyDatatype(
            returnType,
            returnType.typeName  // Use typeName which includes namespace prefix
        )
        if (operation.returns) {
            // operation results may be a Promise
            returns = unionOf(promiseOf(returns), returns)
        }
        // Actions for ABAP RFC modules have 'parameter categories' (import/export/changing/tables) that cannot be called in a flat order.
        // Prevent positional call style there.
        // TODO find a better way to detect ABAP RFC actions
        const isRFC = Object.values(operation.params ?? {}).some(p => Object.keys(p).some(k => k.startsWith('@RFC')))
        // Normalize the operation name to handle delimited identifiers
        const originalName = last(fq)
        const identifier = new Identifier(originalName)
        const normalizedName = identifier.normalised.plain
        const originalNameIfDifferent = identifier.normalised.plain !== identifier.plain ? originalName : undefined
        file.addOperation(normalizedName, params, returns, kind, docify(operation.doc), {named: true, positional: !isRFC}, originalNameIfDifferent)
        file.addImport(baseDefinitions.path)
    }

    /**
     * @param {string} fq - fully qualified name of the type
     * @param {EntityCSN} type - CSN
     */
    #printType(fq, type) {
        LOG.debug(`Printing type ${fq}:\n${JSON.stringify(type, null, 2)}`)
        const { namespace, entityName } = this.entityRepository.getByFqOrThrow(fq)
        const file = this.fileRepository.getNamespaceFile(namespace)

        // Normalize the entity name to handle reserved words and special characters
        const identifier = new Identifier(entityName)
        const normalizedName = identifier.normalised.plain

        // skip references to enums.
        // "Base" enums will always have a builtin type (don't skip those).
        // A type referencing an enum E will be considered an enum itself and have .type === E (skip).
        if (isEnum(type) && !isReferenceType(type) && this.resolver.builtinResolver.resolveBuiltin(type.type)) {
            file.addEnum(fq, normalizedName, csnToEnumPairs(type), docify(type.doc))
            // Add export alias if the normalized name differs from the original
            if (normalizedName !== identifier.plain) {
                file.types.add(this.tsPrinter.printExportAs(normalizedName, identifier.plain))
            }
        } else {
            const isEnumReference = typeof type.type === 'string' && isEnum(this.csn.definitions[type?.type])
            const resolved = this.resolver.resolveAndRequire(type, file)
            if (configuration.brandedPrimitiveTypes && resolved.typeInfo.isBuiltin) {
                resolved.typeName = intersectionOf(resolved.typeName, brandedType(fq))
            }
            // alias
            file.addType(fq, normalizedName, resolved.typeName, isEnumReference)
            // Add export alias if the normalized name differs from the original
            if (normalizedName !== identifier.plain) {
                file.types.add(this.tsPrinter.printExportAs(normalizedName, identifier.plain))
            }
        }
        // TODO: annotations not handled yet
    }

    /**
     * @param {string} fq - fully qualified name of the aspect
     * @param {EntityCSN} aspect - CSN
     */
    #printAspect(fq, aspect) {
        LOG.debug(`Printing aspect ${fq}`)
        const info = this.entityRepository.getByFqOrThrow(fq)
        const { namespace, entityName, inflection } = info
        const file = this.fileRepository.getNamespaceFile(namespace)
        // aspects are technically classes and can therefore be added to the list of defined classes.
        // Still, when using them as mixins for a class, they need to already be defined.
        // So we separate them into another buffer which is printed before the classes.
        file.addClass(entityName, fq)
        file.aspects.add(this.tsPrinter.printSingleLineComment(`the following represents the CDS aspect '${entityName}'`))
        this.#aspectify(fq, aspect, file.aspects, { cleanName: inflection.singular.normalised.plain })
        if (!isType(aspect)) {
            this.#printPlural(info, file.aspects)
        }
    }

    /**
     * @param {string} fq - fully qualified name of the event
     * @param {EntityCSN} event - CSN
     */
    #printEvent(fq, event) {
        const serviceAncestor = this.#findServiceAncestor(fq)
        // File placement: use the generic resolver which stops at the nearest service or context.
        // For events inside a service with dotted names (e.g. `S.X.Y`), `S.X` is a phantom segment
        // not in the CSN, so we use the service ancestor directly when present.
        const namespace = serviceAncestor ?? this.entityRepository.getByFqOrThrow(fq).namespace
        const file = this.fileRepository.getNamespaceFile(namespace)
        const className = fq.slice(namespace.asNamespace().length + 1)
        // The runtime event name strips only the service prefix; explicit namespaces/contexts are kept.
        const runtimeName = serviceAncestor
            ? fq.slice(serviceAncestor.asNamespace().length + 1)
            : fq
        file.addEvent(className, fq, runtimeName)
        const buffer = file.events.buffer
        const body = buffer.createSubBuffer()
        const propOpt = configuration.propertiesOptional
        // FIXME: shouldn't need to change config here! Idea: init Visitor with .options fed from config, then manipulate that
        configuration.propertiesOptional = false
        for (const [ename, element] of Object.entries(event.elements ?? {})) {
            this.visitElement({name: ename, element, file, buffer: body})
        }
        configuration.propertiesOptional = propOpt
        buffer.add(this.tsPrinter.printEvent({entityName: className, body}))
        file.addImport(baseDefinitions.path)
    }

    /**
     * Finds the nearest service ancestor of an event FQ, skipping phantom intermediate segments.
     * Events can have dotted names (`service S { event X.Y : {...} }`), producing FQ `S.X.Y`.
     * `S.X` is never defined in the CSN, so we must skip undefined segments and only anchor
     * on real service definitions. Contexts are intentionally NOT stripped — their name is part
     * of the runtime event identity.
     * @param {string} fq - fully qualified name of the event
     * @returns {Path | null} Path of the enclosing service, or null if none
     */
    #findServiceAncestor(fq) {
        const parts = fq.split('.')
        for (let i = parts.length - 1; i > 0; i--) {
            const ancestor = parts.slice(0, i).join('.')
            const kind = this.csn.definitions[ancestor]?.kind
            if (kind === 'service') {
                return new Path(parts.slice(0, i))
            }
        }
        return null
    }

    /**
     * @param {string} fq - fully qualified name of the service
     * @param {import('./typedefs').resolver.EntityCSN} service - CSN
     */
    #printService(fq, service) {
        LOG.debug(`Printing service ${fq}:\n${JSON.stringify(service, null, 2)}`)
        const { namespace } = this.entityRepository.getByFqOrThrow(fq)
        const file = this.fileRepository.getNamespaceFile(namespace)
        const buffer = file.services.buffer
        const operations = Object.entries(service.operations ?? {}).map(([name, {doc}]) => {
            // Normalize the operation name to match how it's exported in #printOperation
            const normalizedName = new Identifier(name).normalised.plain
            return [
                docify(doc),
                createMember({
                    name: normalizedName,
                    type: `typeof ${normalizedName}`,
                    isStatic: true,
                    isReadonly: true,
                    isDeclare: !configuration.outputDTsFiles,
                })
            ]
        }).flat(2)
        buffer.add(this.tsPrinter.printService({ doc: service.doc, body: operations }))
        buffer.blankLine()
        file.addService(service.name)
    }

    /**
     * A self reference is a property that references the class it appears in.
     * They need to be detected on CDS level, as the emitted TS types will try to
     * refer to types via their alias that hides the aspectification.
     * If we attempt to directly refer to this alias while it has not been fully created,
     * that will result in a TS error.
     * @param {unknown} fq - candidate fully qualified name of the entity
     * @returns {boolean} true, if `entityName` refers to the surrounding class
     * @example
     * ```ts
     * class TreeNode {
     *   value: number
     *   parent: TreeNode // <- self reference
     * }
     * ```
     */
    isSelfReference(fq) {
        return fq === this.contexts.at(-1)?.entity.scoped
    }

    /**
     * Visits a single element in an entity.
     * @param {object} options - options
     * @param {string} options.name - name of the element
     * @param {EntityCSN} options.element - CSN data belonging to the the element.
     * @param {SourceFile} options.file - the namespace file the surrounding entity is being printed into.
     * @param {Buffer} [options.buffer] - buffer to add the definition to. If no buffer is passed, the passed file's class buffer is used instead.
     * @param {TypeResolveOptions} [options.resolverOptions] - custom type resolver options
     * @returns {ReturnType<import('./components/inline').FlatInlineDeclarationResolver['visitElement']>}
     */
    visitElement({name, element, file, buffer = file.classes, resolverOptions}) {
        return this.inlineDeclarationResolver.visitElement({
            name,
            element,
            file,
            buffer,
            // we explicitly pass the "declare" modifier here to avoid problems with noImplicitOverride and useDefineForClassFields in strict tsconfigs
            // but not inside type defs (e.g. parameter types) where this would be a syntax error
            modifiers: getPropertyModifiers(element),
            resolverOptions
        })
    }
}

module.exports = {
    Visitor,
    DRAFT_FIELDS
}
