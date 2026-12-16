import neostandard from 'neostandard'

export default [
  ...neostandard(),
  {
    languageOptions: {
      ecmaVersion: 2026,
      globals: {
        WebSocket: 'readonly'
      }
    }
  }
]
