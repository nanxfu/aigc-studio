/**
 * 零 React 依赖的纯 TS 渲染引擎统一生命周期契约。
 * React 组件只负责挂载 <canvas> 并调用 init / render / resize / dispose。
 */
export interface CanvasRenderEngine<TSource, TParams> {
  readonly initialized: boolean
  readonly disposed: boolean
  init(canvas: HTMLCanvasElement): void
  setSource(source: TSource): void
  render(params: TParams): boolean
  resize(width: number, height: number): void
  dispose(): void
}
