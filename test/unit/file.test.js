'use strict'

const path = require('path')
const { describe, it } = require('node:test')
const assert = require('assert')
const fs = require('node:fs/promises')
const os = require('node:os')
const { pathToFileURL } = require('node:url')
const { Buffer, Path, SourceFile } = require('../../lib/file')
const { configuration } = require('../../lib/config')
const { Identifier } = require('../../lib/components/identifier')

describe('Buffer Tests', () => {
    const buffer = new Buffer(' ')
    it('should have no indent initially', () => assert.strictEqual(buffer.currentIndent, ''))
    it('should have one indent after indenting once', () => {
        buffer.indent()
        assert.strictEqual(buffer.currentIndent, ' ')
    })
    it('should have two indents after indenting twice', () => {
        buffer.indent()
        assert.strictEqual(buffer.currentIndent, '  ')
    })
    it('should have one indent after outdenting once', () => {
        buffer.outdent()
        assert.strictEqual(buffer.currentIndent, ' ')
    })
    it('should have no indent after outdenting twice', () => {
        buffer.outdent()
        assert.strictEqual(buffer.currentIndent, '')
    })
    it('should throw an error when outdenting below zero', () => {
        assert.throws(() => buffer.outdent())
        assert.strictEqual(buffer.currentIndent, '')
    })

    it('should add part A to the buffer', () => {
        buffer.add('A')
        assert.strictEqual(buffer.parts.length, 1)
    })
    it('should add part B to the buffer and join correctly', () => {
        buffer.add('B')
        assert.strictEqual(buffer.join('-'), 'A-B')
    })
    it('should clear the buffer', () => {
        buffer.clear()
        assert.strictEqual(buffer.parts.length, 0)
        assert.strictEqual(buffer.join(), '')
    })
})

describe('Path Tests', () => {
    it('should convert path to namespace', () => {
        let p = new Path(['a', 'b', 'c'])
        assert.strictEqual(p.asNamespace(), 'a.b.c')
    })

    it('should convert path to identifier', () => {
        let p = new Path(['a', 'b', 'c'])
        assert.strictEqual(p.asIdentifier(), '_a_b_c')
        p = new Path([])
        assert.strictEqual(p.asIdentifier(), '_')
    })

    it('should convert path to directory', () => {
        let p = new Path(['a', 'b', 'c'])
        assert.strictEqual(p.asDirectory(), './a/b/c')
        assert.strictEqual(p.asDirectory({relative: 'a/b'}), './c')
        assert.strictEqual(p.asDirectory({relative: 'a/b/c/d/e'}), './../..')
        assert.strictEqual(p.asDirectory({relative: 'a/b/x/y'}), './../../c')
        assert.strictEqual(p.asDirectory({local: false}), 'a/b/c')
        assert.strictEqual(p.asDirectory({posix: false, local: false}), path.join('a','b','c'))
        assert.strictEqual(p.asDirectory({posix: false}), '.' + path.sep + path.join('a','b','c'))
        p = new Path([])
        assert.strictEqual(p.asDirectory({local: false}), '.')
    })

    it('should check if path is current working directory', () => {
        let p = new Path(['a', 'b', 'c'])
        assert.strictEqual(p.isCwd(), false)
        assert.strictEqual(p.isCwd(p.asDirectory()), true)
        assert.strictEqual(p.isCwd('./a/b/c'), true)
        assert.strictEqual(p.isCwd('./x/y/z'), false)
        p = new Path([])
        assert.strictEqual(p.isCwd(), true)
        assert.strictEqual(p.isCwd(p.asDirectory()), true)
        assert.strictEqual(p.isCwd('./a/b/c'), false)
    })

    it('should get parent path', () => {
        let p = new Path(['a', 'b', 'c'])
        assert.strictEqual(p.asNamespace(), 'a.b.c')
        p = p.getParent()
        assert.strictEqual(p.asNamespace(), 'a.b')
        p = p.getParent()
        assert.strictEqual(p.asNamespace(), 'a')
        p = p.getParent()
        assert.strictEqual(p.asNamespace(), '')
        p = p.getParent()
        assert.strictEqual(p.asNamespace(), '')
    })
})

describe('SourceFile Tests', () => {
    it('should add imports correctly', () => {
        const sf = new SourceFile('.')
        const impNo = sf.getImports().parts.length
        sf.addImport(new Path(['a', 'b']))
        assert.strictEqual(sf.getImports().parts.length, impNo + 1)
        sf.addImport(new Path(['a', 'b']))
        assert.strictEqual(sf.getImports().parts.length, impNo + 1)
        sf.addImport(new Path(['a', 'b', 'c']))
        assert.strictEqual(sf.getImports().parts.length, impNo + 2)
        sf.addImport(new Path([]))
        assert.strictEqual(sf.getImports().parts.length, impNo + 2)
    })

    for (const targetModuleType of ['cjs', 'esm']) {
        it(`should preserve service names as data in ${targetModuleType} exports`, async t => {
            const previousModuleType = configuration.targetModuleType
            const previousUseEntitiesProxy = configuration.useEntitiesProxy
            t.after(() => {
                configuration.targetModuleType = previousModuleType
                configuration.useEntitiesProxy = previousUseEntitiesProxy
            })
            configuration.targetModuleType = targetModuleType
            configuration.useEntitiesProxy = true

            const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-typer-service-'))
            t.after(() => fs.rm(directory, { recursive: true, force: true }))
            // Service-only modules import the proxy helper but never call it.
            await fs.mkdir(path.join(directory, '_'))
            await fs.writeFile(path.join(directory, '_', 'index.js'), 'exports.createEntityProxy = () => {}')

            const names = [
                'my.namespace.SafeService',
                'my.namespace.Quote\'Service',
                'evil\', injected: (() => { throw new Error(\'service name executed\') })(), tail: \'.SafeService',
                'O\'Reilly.SafeService',
                'quotes\'"\\\n\r\t\u0000\u2028\u2029.SafeService'
            ]
            await Promise.all(names.map(async (name, index) => {
                const sf = new SourceFile('.')
                sf.addService(name)
                const filename = path.join(directory, sf.jsPrinter.nameFile(`service-${index}`))
                await fs.writeFile(filename, sf.toJSExports())
                const service = targetModuleType === 'cjs'
                    ? require(filename)
                    : (await import(pathToFileURL(filename).href)).default
                assert.strictEqual(service.name, name)
                if (targetModuleType === 'cjs') {
                    const exportName = new Identifier(name.split('.').at(-1)).normalised.plain
                    assert.strictEqual(service[exportName], service)
                }
            }))
        })
    }
})
