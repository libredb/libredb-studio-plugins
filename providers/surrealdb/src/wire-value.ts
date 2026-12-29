/**
 * A typed value as the loader reads it: `value` names the one member that is set, and a number, a text or a flag at its
 * zero, an empty list and an empty message are absent, so every reader takes an absent member as its zero.
 */

export interface WireSeconds {
  readonly seconds?: string;
  readonly nanos?: number;
}
export interface WireDecimal {
  readonly value?: string;
}
export interface WireList {
  readonly values?: readonly WireValue[];
}
export interface WireObject {
  readonly items?: readonly { readonly key?: string; readonly value?: WireValue }[];
}
export interface WireUuid {
  readonly bytes?: Uint8Array;
}
export interface WireBound<Of> {
  readonly bound?: string;
  readonly inclusive?: Of;
  readonly exclusive?: Of;
}
export interface WireRange<Of> {
  readonly start?: WireBound<Of>;
  readonly end?: WireBound<Of>;
}
export interface WirePoint {
  readonly x?: number;
  readonly y?: number;
}
export interface WireLine {
  readonly points?: readonly WirePoint[];
}
export interface WirePolygon {
  readonly exterior?: WireLine;
  readonly interiors?: readonly WireLine[];
}
export interface WireGeometry {
  readonly geometry?: string;
  readonly point?: WirePoint;
  readonly line?: WireLine;
  readonly polygon?: WirePolygon;
  readonly multi_point?: WireLine;
  readonly multi_line?: { readonly lines?: readonly WireLine[] };
  readonly multi_polygon?: { readonly polygons?: readonly WirePolygon[] };
  readonly collection?: { readonly geometries?: readonly WireGeometry[] };
}
export interface WireKey {
  readonly id?: string;
  readonly int64?: string;
  readonly string?: string;
  readonly uuid?: WireUuid;
  readonly array?: WireList;
  readonly range?: WireRange<WireKey>;
  readonly object?: WireObject;
  readonly float64?: number;
  readonly decimal?: WireDecimal;
}
export interface WireRecordId {
  readonly table?: string;
  readonly id?: WireKey;
}
export interface WireValue {
  readonly value?: string;
  readonly bool?: boolean;
  readonly int64?: string;
  readonly u64?: string;
  readonly i8?: number;
  readonly u8?: number;
  readonly i16?: number;
  readonly u16?: number;
  readonly i32?: number;
  readonly u32?: number;
  readonly f16?: number;
  readonly f32?: number;
  readonly float64?: number;
  readonly decimal?: WireDecimal;
  readonly bigdecimal?: WireDecimal;
  readonly string?: string;
  readonly bytes?: Uint8Array;
  readonly duration?: WireSeconds;
  readonly datetime?: WireSeconds;
  readonly timestamp?: WireSeconds;
  readonly date?: { readonly days?: number };
  readonly time?: { readonly nanos?: string };
  readonly interval?: { readonly months?: number; readonly days?: number; readonly micros?: string };
  readonly uuid?: WireUuid;
  readonly geometry?: WireGeometry;
  readonly table?: string;
  readonly record_id?: WireRecordId;
  readonly string_record_id?: string;
  readonly file?: { readonly bucket?: string; readonly key?: string };
  readonly range?: WireRange<WireValue>;
  readonly regex?: string;
  readonly object?: WireObject;
  readonly array?: WireList;
  readonly set?: WireList;
}
