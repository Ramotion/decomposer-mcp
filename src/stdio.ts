/** Stdio MCP uses stdout for protocol messages. Analysis logs must stay on stderr. */
console.log = console.error;
console.info = console.error;
console.warn = console.error;
