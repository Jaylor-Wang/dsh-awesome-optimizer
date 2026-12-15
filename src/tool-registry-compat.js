export function getStepTool(tools, name, agent, toolStep) {
  const definition = tools?.get?.(name, agent);
  return definition !== undefined && (toolStep?.declares(definition) ?? true) ? definition : undefined;
}

export function createToolExecutionSource(tools) {
  return {
    get: (name, agent, toolStep) => getStepTool(tools, name, agent, toolStep)
  };
}
