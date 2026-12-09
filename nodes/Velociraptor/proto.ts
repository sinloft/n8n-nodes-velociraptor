// Minimal subset of the Velociraptor gRPC API, embedded as a string so the
// package has no runtime file dependencies (n8n-node build only copies images).
//
// Field numbers mirror upstream Velociraptor v0.77.4:
//   actions/proto/vql.proto     — VQLEnv, VQLRequest, VQLCollectorArgs, VQLResponse
//   api/proto/datastore.proto   — VFSFileBuffer
//   api/proto/api.proto         — service API { Query, VFSGetBuffer }
// Unknown fields are ignored by protobuf, so this stays wire-compatible with
// older servers (tested against 0.75.x) as well.

export const VELOCIRAPTOR_PROTO = `
syntax = "proto3";

package proto;

message VQLEnv {
  string key = 1;
  string value = 2;
  string comment = 3;
}

message VQLRequest {
  string VQL = 1;
  string Name = 2;
}

message VQLCollectorArgs {
  repeated VQLRequest Query = 2;
  repeated VQLEnv env = 3;
  uint64 max_row = 4;
  uint64 max_wait = 6;
  uint64 timeout = 25;
  string org_id = 35;
}

message VQLResponse {
  string Response = 1;
  repeated string Columns = 2;
  uint64 timestamp = 4;
  uint64 query_id = 5;
  uint64 part = 6;
  uint64 total_rows = 7;
  string log = 9;
}

message VFSFileBuffer {
  string client_id = 1;
  uint64 offset = 3;
  uint32 length = 4;
  bytes data = 5;
  repeated string components = 6;
  string org_id = 7;
  optional bool padding = 8;
  int64 path_type = 12;
}

service API {
  rpc Query (VQLCollectorArgs) returns (stream VQLResponse) {}
  rpc VFSGetBuffer (VFSFileBuffer) returns (VFSFileBuffer) {}
}
`;
