// Project files that may start a Python ASGI server from outside Python (container, process manager, task runner and
// deployment files). Kept free of parser imports: the project snapshot uses it to notice launch command edits.
export const launchFile = (name: string) =>
  /^(?:Dockerfile(?:[.-][\w.-]+)?|[\w.-]+\.dockerfile|(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml|Procfile(?:\.[\w.-]+)?|[\w.-]+\.sh|(?:GNU)?makefile|pyproject\.toml|setup\.cfg|fly\.toml|render\.yaml|app\.yaml)$/i
    .test(name);
