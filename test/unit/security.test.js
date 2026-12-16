'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const { afterEach, beforeEach, describe, it } = require('node:test')
const acorn = require('acorn')
const cds = require('@sap/cds')
const compiler = require('@sap/cds-compiler')
const ts = require('typescript')
const { configuration } = require('../../lib/config')
const { SourceFile, Path, writeout } = require('../../lib/file')
const { Visitor } = require('../../lib/visitor')
const { Identifier, enquote, printIdentifier } = require('../../lib/components/identifier')
const { csnToEnumPairs } = require('../../lib/components/enum')
const { FlatInlineDeclarationResolver, StructuredInlineDeclarationResolver } = require('../../lib/components/inline')
const { CJSPrinter, ESMPrinter, overrideNameProperty } = require('../../lib/printers/javascript')
const { docify, brandedType, stringIdent } = require('../../lib/printers/wrappers')
const { printStringLiteral, printPropertyAccess, printSingleLineComment } = require('../../lib/printers/escaping')

const names = [
    'Books',
    '',
    'Books\n',
    'Books\r',
    'Books\u2028',
    'Books\u2029',
    'Books\'"\\\n\r\t\u0000\u2028\u2029',
    'Books\', injected: (() => { throw new Error(\'name executed\') })(), tail: \'',
    'Books\', (() => { throw new Error(\'proxy executed\') })(), \'',
    'Books[(() => { throw new Error(\'property executed\') })()]',
    'Books\nthrow new Error(\'comment executed\')//',
    'Books"; throw new Error(\'alias executed\'); //',
    'Books*/\nthrow new Error(\'documentation executed\')/*'
]

describe('Generated code security', () => {
    let previousConfiguration
    beforeEach(() => {
        previousConfiguration = {
            targetModuleType: configuration.targetModuleType,
            useEntitiesProxy: configuration.useEntitiesProxy,
            outputDTsFiles: configuration.outputDTsFiles
        }
    })
    afterEach(() => Object.assign(configuration, previousConfiguration))

    it('should round-trip raw names through string and property contexts', () => {
        for (const name of names) {
            assert.equal(vm.runInNewContext(printStringLiteral(name)), name)
            assert.equal(vm.runInNewContext(stringIdent(name)), name)
            assert.equal(vm.runInNewContext(`({ ${enquote(name)}: 42 })[${printStringLiteral(name)}]`), 42)
            assert.equal(vm.runInNewContext(printPropertyAccess('object', name), { object: { [name]: 42 } }), 42)
            const clazz = vm.runInNewContext(`class SafeClass {}; ${overrideNameProperty('SafeClass', name)}; SafeClass`)
            assert.equal(clazz.name, name)
            assert.equal(new Identifier(name).plain, name.split('.').at(-1))
        }
    })

    it('should reject unsafe bindings instead of treating them as literals', () => {
        for (const name of [...names.slice(1), 'class', 'await', 'x.y']) {
            assert.throws(() => printIdentifier(name), /Invalid generated binding identifier/)
            assert.throws(() => new CJSPrinter().printConstant(name, '{}'), /Invalid generated binding identifier/)
            assert.throws(() => new ESMPrinter().printImport(name, 'safe'), /Invalid generated binding identifier/)
        }
        assert.equal(printIdentifier('_SafeClass'), '_SafeClass')
        assert.match(new Path(['quote\'namespace']).asIdentifier(), /^[_$a-zA-Z][$\w]*$/)
    })

    it('should keep every line of model-derived comments and documentation inert', () => {
        for (const name of names) {
            vm.runInNewContext(`${printSingleLineComment(name)}\n42`)
            vm.runInNewContext(`${docify([name]).join('\n')}\n42`)
        }
    })

    it('should encode import specifiers and qualified export property names', () => {
        for (const printer of [new CJSPrinter(), new ESMPrinter()]) {
            for (const name of names) {
                const source = [
                    printer.printImport('dependency', name),
                    printer.printDefaultImport('defaultDependency', name),
                    printer.printDeconstructedImport(['helper'], name),
                    printer.printExport('Safe', '{}'),
                    printer.printExport(`Safe.${name}`, '42')
                ].join('\n')
                acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
            }
        }
    })

    it('should encode type lookups and branded string types', () => {
        for (const name of names) {
            const flatLookup = FlatInlineDeclarationResolver.prototype.getTypeLookup([name])
            const structuredLookup = StructuredInlineDeclarationResolver.prototype.getTypeLookup([name])
            assert.equal(flatLookup, `[${printStringLiteral(name)}]`)
            assert.equal(structuredLookup, flatLookup)
            const result = ts.transpileModule(`type Brand = ${brandedType(name)}; type Lookup = Brand${flatLookup}`, { reportDiagnostics: true })
            assert.equal(result.diagnostics.length, 0)
        }
    })

    it('should reject executable values in non-string CSN enums', () => {
        assert.throws(() => csnToEnumPairs({ type: 'cds.Integer', enum: { unsafe: { val: '(() => { throw Error() })()' } } }), /Invalid non-string enum value/)
        for (const value of ['1\n', '1\r', '1\u2028', '1\u2029', '1; globalThis.injected = true', '0x10', '1n', 'Infinity', 'NaN']) {
            assert.throws(() => csnToEnumPairs({ type: 'cds.Integer64', enum: { unsafe: { val: value } } }), /Invalid non-string enum value/)
        }
    })

    it('should preserve compiler-produced numeric literal strings without rounding', () => {
        configuration.outputDTsFiles = false
        for (const [type, literal] of [
            ['Integer64', '9007199254740993'],
            ['Integer64', '-9007199254740993'],
            ['Decimal', '12345678901234567890.123456789'],
            ['Decimal', '1.234567890123456789e+20'],
            ['Decimal', '+9007199254740993']
        ]) {
            const csn = compiler.compileSources({ 'model.cds': `type Precise : ${type} enum { exact = ${literal}; }` })
            assert.equal(csn.definitions.Precise.enum.exact.val, literal)
            const token = literal.replace(/^\+/, '')
            assert.equal(csnToEnumPairs(csn.definitions.Precise)[0][1], token)
            const linked = cds.linked(csn)
            const file = new Visitor({ xtended: linked, inferred: linked }).getWriteoutFiles().find(file => file.enums?.data.length)
            const source = file.toTypeDefs()
            assert.ok(source.includes(token))
            const result = ts.transpileModule(source, { reportDiagnostics: true })
            assert.equal(result.diagnostics.length, 0)
        }
    })

    it('should normalize included aspect names and keep malicious includes inert when executed', () => {
        const malicious = 'AAspect(Base) { static { globalThis["__includeExecuted"] = true } }; return class Other extends Base { //'
        for (const outputDTsFiles of [false, true]) {
            configuration.outputDTsFiles = outputDTsFiles
            for (const name of ['A B', 'class', malicious]) {
                const delimited = `![${name.replaceAll(']', ']]')}]`
                const linked = cds.linked(compiler.compileSources({
                    'model.cds': `aspect A {} aspect ${delimited} : A { shared: String; } entity Books : ${delimited} { key ID: Integer; }`
                }))
                const file = new Visitor({ xtended: linked, inferred: linked }).getWriteoutFiles().find(file => file.inflections?.length)
                const result = ts.transpileModule(file.toTypeDefs(), {
                    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
                    reportDiagnostics: true
                })
                assert.equal(result.diagnostics.length, 0)
                if (!outputDTsFiles) {
                    const context = { exports: {}, require: () => ({ Entity: class {} }) }
                    vm.runInNewContext(result.outputText, context)
                    assert.equal(typeof context.exports.Book, 'function')
                    assert.doesNotThrow(() => new context.exports.Book())
                    assert.equal(context.__includeExecuted, undefined)
                }
            }
        }
    })

    it('should match qualified inheritance references to collision-aware normalized declarations', () => {
        configuration.outputDTsFiles = false
        const linked = cds.linked({ definitions: {
            'base.Parent': { kind: 'aspect', '@singular': 'A B', elements: {} },
            'model.Child': { kind: 'aspect', '@singular': 'A B', includes: ['base.Parent'], elements: {} },
            'model.Books': { kind: 'entity', includes: ['model.Child'], elements: { ID: { key: true, type: 'cds.Integer' } } }
        } })
        const files = new Visitor({ xtended: linked, inferred: linked }).getWriteoutFiles()
        const baseExports = {}
        for (const namespace of ['base', 'model']) {
            const file = files.find(file => file.path.asNamespace() === namespace)
            const result = ts.transpileModule(file.toTypeDefs(), {
                compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
                reportDiagnostics: true
            })
            assert.equal(result.diagnostics.length, 0)
            const context = {
                exports: namespace === 'base' ? baseExports : {},
                require: specifier => specifier.includes('base') ? baseExports : { Entity: class {} }
            }
            vm.runInNewContext(result.outputText, context)
            if (namespace === 'model') assert.doesNotThrow(() => new context.exports.Book())
        }
    })

    it('should preserve raw namespaces in service names, proxy arguments, and CDS lookups', () => {
        configuration.targetModuleType = 'cjs'
        for (const useEntitiesProxy of [true, false]) {
            configuration.useEntitiesProxy = useEntitiesProxy
            for (const namespace of names) {
                const file = new SourceFile(new Path([namespace]))
                file.addService(`${namespace}.SafeService`)
                file.addInflection({ singular: 'Book', plural: 'Books', original: 'Books' })
                const calls = []
                const context = {
                    module: { exports: {} },
                    require: () => ({
                        createEntityProxy(parts) {
                            calls.push(parts[0])
                            return { name: parts.filter(Boolean).join('.') }
                        },
                        entities(ns) {
                            calls.push(ns)
                            return { Books: { name: `${ns ? ns + '.' : ''}Books` } }
                        }
                    })
                }
                vm.runInNewContext(file.toJSExports(), context)
                assert.equal(context.module.exports.name, `${namespace}.SafeService`)
                assert.equal(context.module.exports.Book.name, `${namespace ? namespace + '.' : ''}Books`)
                assert.ok(calls.length)
                assert.ok(calls.every(ns => ns === namespace))
            }
        }
    })

    it('should encode delimited enum and class-member keys in generated TypeScript', () => {
        configuration.outputDTsFiles = false
        const name = 'key"; throw new Error(\'member executed\'); //'
        const linked = cds.linked({ definitions: { Books: {
            kind: 'entity',
            elements: {
                ID: { key: true, type: 'cds.Integer' },
                [name]: { type: 'cds.String', enum: { [name]: { val: name } } }
            }
        } } })
        const file = new Visitor({ xtended: linked, inferred: linked }).getWriteoutFiles().find(file => file.inflections?.length)
        const result = ts.transpileModule(file.toTypeDefs(), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
            reportDiagnostics: true
        })
        assert.equal(result.diagnostics.length, 0)
        const context = { exports: {}, require: () => ({ Entity: class {} }) }
        vm.runInNewContext(result.outputText, context)
        assert.equal(context.exports.Book[name][name], name)
    })

    it('should reject unsafe output namespace paths before writing files', async () => {
        await Promise.all(['..', '.', 'a/b', 'a\\b', 'a\u0000b'].map(part =>
            assert.rejects(writeout('unused', [new SourceFile(new Path([part]))]), /Invalid namespace path/)))
    })

    for (const targetModuleType of ['cjs', 'esm']) {
        for (const useEntitiesProxy of [true, false]) {
            it(`should import entity names as data (${targetModuleType}, proxy=${useEntitiesProxy})`, async t => {
                configuration.targetModuleType = targetModuleType
                configuration.useEntitiesProxy = useEntitiesProxy
                configuration.outputDTsFiles = true
                const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-typer-security-'))
                t.after(() => fs.rm(directory, { recursive: true, force: true }))
                await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ type: targetModuleType === 'esm' ? 'module' : 'commonjs' }))
                await fs.mkdir(path.join(directory, '_'))
                const helper = 'const createEntityProxy = parts => ({ name: parts.filter(Boolean).join(\'.\') })'
                await fs.writeFile(path.join(directory, '_', 'index.js'), targetModuleType === 'esm' ? `export ${helper}` : `${helper}; exports.createEntityProxy = createEntityProxy`)
                const cdsDirectory = path.join(directory, 'node_modules', '@sap', 'cds')
                await fs.mkdir(cdsDirectory, { recursive: true })
                await fs.writeFile(path.join(cdsDirectory, 'package.json'), '{"main":"index.cjs"}')

                const modelNames = names.filter(name => name && !/[\r\n\u2028\u2029]/.test(name) && !name.includes('\u0000'))
                const model = modelNames.map((name, index) => `namespace test${index}; entity ![${name.replaceAll(']', ']]')}] { key ID: Integer; }`)
                // Compile models separately so each may have its own namespace.
                const files = model.map(source => {
                    const linked = cds.linked(compiler.compileSources({ 'model.cds': source }))
                    return new Visitor({ xtended: linked, inferred: linked }).getWriteoutFiles().find(file => file.inflections?.length)
                })
                const definitions = Object.fromEntries(files.map((file, index) => [file.path.asNamespace(), { [file.inflections[0].original]: { name: `test${index}.${modelNames[index]}` } }]))
                await fs.writeFile(path.join(cdsDirectory, 'index.cjs'), `const definitions = ${JSON.stringify(definitions)}; exports.entities = namespace => definitions[namespace]`)
                await Promise.all(files.map(async (file, index) => {
                    const output = path.join(directory, file.path.asDirectory({ local: false }))
                    await fs.mkdir(output, { recursive: true })
                    const filename = path.join(output, 'index.js')
                    await fs.writeFile(filename, file.toJSExports())
                    const exports = targetModuleType === 'cjs' ? require(filename) : await import(pathToFileURL(filename).href)
                    const { singular, plural } = file.inflections[0]
                    assert.equal(exports[singular].name, `test${index}.${modelNames[index]}`)
                    assert.equal(exports[plural].name, `test${index}.${modelNames[index]}`)
                }))
            })
        }

        it(`should keep model-derived names inert in compiled TypeScript (${targetModuleType})`, () => {
            configuration.targetModuleType = targetModuleType
            configuration.outputDTsFiles = false
            for (const name of names.filter(Boolean)) {
                // CSN may contain names that the CDS parser would reject (e.g. newlines).
                const linked = cds.linked({ definitions: { [name]: { kind: 'entity', elements: { ID: { key: true, type: 'cds.Integer' } } } } })
                const file = new Visitor({ xtended: linked, inferred: linked }).getWriteoutFiles().find(file => file.inflections?.length)
                const result = ts.transpileModule(file.toTypeDefs(), {
                    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
                    reportDiagnostics: true
                })
                assert.equal(result.diagnostics.length, 0)
                const context = { exports: {}, require: () => ({ Entity: class {} }) }
                vm.runInNewContext(result.outputText, context)
                assert.equal(context.exports[file.inflections[0].singular].name, name)
                assert.equal(context.exports[file.inflections[0].plural].name, name)
            }
        })
    }
})
