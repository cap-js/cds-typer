const fs = require('node:fs')
const path = require('node:path')
const cds = require('@sap/cds')
const { camelToSnake, getProjectTargetType } = require('./util')
const { LOG } = require('./logging')

/**
 * Makes properties of an object accessible in both camelCase and snake_case.
 * Snake_case gets precedence over camelCase.
 * @template {object} T
 * @param {T} target - The object to proxy.
 * @returns {T} - The proxied object.
 */
const camelSnakeHybrid = target => {
    const proxy = new Proxy(target, {
        get(target, prop) {
            const values = /** @type {Record<PropertyKey, unknown>} */ (target)
            return values[camelToSnake(/** @type {string} */ (prop))] ?? values[prop]
        },
        set(target, p, v) {
            const values = /** @type {Record<PropertyKey, unknown>} */ (target)
            values[camelToSnake(/** @type {string} */ (p))] = v
            return true
        }
    })
    // need to make sure all properties are initially available in snake_case
    for (const [k,v] of Object.entries(target)) {
        /** @type {Record<string, unknown>} */ (proxy)[k] = v
    }
    return proxy
}
class Config {
    /** @type {Record<string, unknown>} */
    static #defaults = {}
    static get defaults () {
        // these are the exact defaults that are used when cds-typer is loaded as cds plugin
        // which will shove the values into cds.env. When executed standalone, without cds environment,
        // we need to load them from package.json ourselves.
        if (Object.keys(Config.#defaults).length) return Config.#defaults
        try {
            const packageJsonPath = path.resolve(__dirname, path.join('..', 'package.json'))
            const pjson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
            Config.#defaults = pjson.cds.typer
        } catch (e) {
            LOG.error(`Failed to load default configuration from package.json: ${e instanceof Error ? e.stack : JSON.stringify(e)}`)
        }
        return Config.#defaults
    }

    /** @type {Record<string, unknown> | undefined} */
    values = undefined
    /** @type {Record<PropertyKey, unknown> | undefined} */
    proxy = undefined

    init () {
        const values = /** @type {Record<string, unknown>} */ ({...Config.defaults, ...(cds.env.typer ?? {})})
        this.values = values
        this.proxy = camelSnakeHybrid(values)
        if (this.proxy.targetModuleType === 'auto') {
            const type = getProjectTargetType(cds.root)
            let detectedType = 'cjs'
            if (type) {
                LOG.info(`automatically detected module type '${type}' in ${cds.root}`)
                detectedType = type
            } else {
                LOG.warn(`target module type was set to 'auto', but could not detect module type in ${cds.root}. Falling back to cjs`)
            }
            this.values.targetModuleType = detectedType
            this.proxy.targetModuleType = detectedType
        }
    }

    constructor() {
        // proxy around config still allows arbitrary property access:
        // require('config').configuration.logLevel = 'warn' will work
        // eslint-disable-next-line no-constructor-return
        return new Proxy(this, {
            get(target, prop) {
                // lazy loading of cds.env
                // if we don't do this, configuration will load cds.env whenever it is
                // first imported anywhere (even by proxy from, say, cli.js).
                // So we don't get to modify cds.env before that, which is important
                // in cds-build.js.
                // FIXME: revisit. This is horrible.
                if (target.values === undefined) target.init()
                const members = /** @type {Config & Record<PropertyKey, unknown>} */ (target)
                const proxy = /** @type {Record<PropertyKey, unknown>} */ (target.proxy)
                return members[prop] ?? proxy[prop]
            },
            set(target, p, v) {
                if (target.values === undefined) target.init()

                // this.value, this.proxy etc should not be forwarded to the wrapped values
                const members = /** @type {Config & Record<PropertyKey, unknown>} */ (target)
                const proxy = /** @type {Record<PropertyKey, unknown>} */ (target.proxy)
                if (members[p]) {
                    members[p] = v
                } else {
                    proxy[p] = v
                }
                return true
            }
        })
    }

    /**
     * @param {string} key - The key to set.
     * @param {any} value - The value to set
     */
    setOne (key, value) {
        /** @type {Record<PropertyKey, unknown>} */ (this.proxy)[key] = value
    }

    /**
     * @param {object} props - The properties to set.
     */
    setMany (props) {
        for (const [k,v] of Object.entries(props)) {
            /** @type {Record<PropertyKey, unknown>} */ (this.proxy)[k] = v
        }
    }

    /**
     * Resets the config value and sets all its values from another passed
     * config object. This allows to keep the reference to the same object.
     * @param {Config} config - Another config object to set all config entries from.
     */
    setFrom (config) {
        this.values = {}
        this.proxy = camelSnakeHybrid(this.values)
        this.setMany(/** @type {Record<string, unknown>} */ (config.values))
    }

    clone () {
        const res = new Config()
        res.init()
        res.setMany(/** @type {Record<string, unknown>} */ (this.values))
        return res
    }
}

module.exports = {
    camelSnakeHybrid,
    /** @type {import('./typedefs').config.Configuration} */
    // @ts-expect-error - the proxy exposes Configuration properties dynamically.
    configuration: new Config()
}
