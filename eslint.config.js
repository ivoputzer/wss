import neostandard from 'neostandard'

export default [
  ...neostandard({
    ignores: ['coverage/**']
  }),
  {
    languageOptions: {
      ecmaVersion: 2026,
      globals: {
        WebSocket: 'readonly'
      }
    }
  }
]
