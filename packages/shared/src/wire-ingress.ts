import type {
  VtxAgentResult,
  VtxEvent,
  VtxHeartbeat,
  VtxHello,
  VtxPolicyAck,
  VtxRequest,
  VtxResponse,
} from "./protocol.js";

/**
 * Fields checked by the wire ingress classifiers, rather than full payload schemas.
 * Other fields are deliberately left unrestricted: classifyFromClient/Agent route
 * frames by envelope shape and downstream handlers validate their own payloads.
 */
type ClientHello = Pick<VtxHello, "type" | "wireVersion"> & { role: "mcp" | "cli" };
type AgentHello = Pick<VtxHello, "type" | "wireVersion"> & { role: "browser-agent" };
type TypedRequest = Pick<VtxRequest, "action" | "id"> & { type: "request" };
type LegacyRequest = Pick<VtxRequest, "action" | "id"> & { type?: never };
type Response = Pick<VtxResponse, "action" | "id"> & { type: "response" };
type Event = Pick<VtxEvent, "event" | "timestamp" | "data"> & { type: "event" };
type Heartbeat = Pick<VtxHeartbeat, "type" | "timestamp">;
type AgentResult = Pick<VtxAgentResult, "type" | "id">;
type PolicyAck = Pick<VtxPolicyAck, "type" | "epoch" | "revision">;

export type VtxClientIngress = ClientHello | TypedRequest | LegacyRequest | Heartbeat;
export type VtxAgentIngress = AgentHello | Response | Event | Heartbeat | AgentResult | PolicyAck;
