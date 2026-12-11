/** localStorage, который не падает в приватном режиме и т.п. */
export const storage = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  set(key: string, v: string): void {
    try {
      localStorage.setItem(key, v)
    } catch {
      /* приватный режим и т.п. */
    }
  },
}
