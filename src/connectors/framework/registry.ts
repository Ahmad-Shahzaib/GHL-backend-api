import { Connector } from './types';

const connectors = new Map<string, Connector>();

export function registerConnector(connector: Connector): void {
  if (connectors.has(connector.key)) throw new Error(`Connector "${connector.key}" is already registered`);
  connectors.set(connector.key, connector);
}

export function getConnector(key: string): Connector | undefined { return connectors.get(String(key).toLowerCase()); }
export function listConnectors(): Connector[] { return [...connectors.values()]; }
/** Test helper. */
export function clearConnectors(): void { connectors.clear(); }
