import assert from 'node:assert/strict'
import test from 'node:test'

/** Evaluate the browser module with a minimal loader/React stub. */
test('client module registers the settings section and icon', async () => {
  let loaded = null
  const styles = []
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition
      },
    },
    isSecureContext: false,
  }
  globalThis.document = {
    createElement() {
      return {
        dataset: {},
        textContent: '',
        remove() {},
      }
    },
    head: { appendChild(style) { styles.push(style) } },
  }
  const React = {
    createElement() { return null },
    useState(value) { return [value, () => {}] },
    useEffect() {},
    useCallback(fn) { return fn },
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
    },
  }
  const require = (name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  }

  await import('../client.js')
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-mobile-remote')
  const plugin = loaded.factory(require)
  assert.deepEqual(plugin.inject, ['slots', 'locale'])

  const registrations = []
  const locales = []
  const ctx = {
    effect(callback) {
      callback()
    },
    locale: {
      register(namespace, dictionaries) {
        locales.push({ namespace, dictionaries })
        return () => {}
      },
      bind() { return (key) => key },
    },
    slots: {
      inject(_key, callback) { callback() },
      register(options) {
        registrations.push(options)
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.ok(styles.length >= 1)
  assert.ok(registrations.some((item) => item.name === 'settings.section' && item.id === 'dsh-mobile-remote'))
  assert.ok(registrations.some((item) => item.name === 'settings.section.icon' && item.id === 'dsh-mobile-remote'))
  const locale = locales.find((item) => item.namespace === 'dsh-mobile-remote')
  assert.ok(locale)
  assert.equal(locale.dictionaries.zh.serveError, undefined)
  assert.match(locale.dictionaries.zh.accessError, /链接生成失败/)
  assert.ok(locale.dictionaries.en['reason.access-link-error'])
  assert.match(locale.dictionaries.zh['reason.access-link-error'], /访问链接/)
})
