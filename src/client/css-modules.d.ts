/** CSS Modules type shim: the tsdown plugin inlines .module.css at build time. */
declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}
