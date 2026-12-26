/**
 * Global type declarations for TypeScript
 */

declare namespace vi {
  interface Mock {
    (...args: any[]): any
    clearHistory(): void
    getMockName(): string
    mockClear(): void
    mockReset(): void
    mockImplementation(fn?: any): any
    mockImplementationOnce(fn?: any): any
    mockRejectedValue(value?: any): void
    mockRejectedValueOnce(value?: any): void
    mockResolvedValue(value?: any): void
    mockResolvedValueOnce(value?: any): void
    mockReturnThis(): any
    mockReturnValue(value?: any): void
    mockReturnValueOnce(value?: any): void
    restore(): void
    withImpl(fn: any): any
    mock: any
  }

  function fn(): any
  function mockFn(): any
  function spyOn<T extends Record<string, any>>(object: T, method: keyof T): T[keyof T]
  function useFakeTimers(): any
  function clearAllTimers(): void
  function advanceTimersByTime(ms: number | string): void
  function runOnlyPendingTimers(): void
  function doUnmock(moduleId: string): void
  function unmock(moduleId: string): void
  function mock(moduleId: string, implementation: any): void
  function mocked<T>(moduleExports: T): any
  function createMockInstance<T extends new (...args: any[]) => any>(ctor: T): any
  function restoreAllMocks(): void
  function stubGlobal<T extends object>(name: string | object, value: T): void
}
