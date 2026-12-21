// Keep the standalone reader's pointer-based JavaScript API.
export async function createModule(options = {}, load) {
  const binary = options.wasmBinary ?? (await load(options.locateFile?.("om_file_format.wasm")));
  const { instance } = await WebAssembly.instantiate(binary);
  const { memory, malloc, free } = instance.exports;
  let bytes = new Uint8Array(memory.buffer);
  let view = new DataView(memory.buffer);

  function refresh() {
    if (bytes.buffer !== memory.buffer) {
      bytes = new Uint8Array(memory.buffer);
      view = new DataView(memory.buffer);
    }
  }

  const module = {
    calledRun: true,
    _malloc: malloc,
    _free: free,
    get HEAPU8() {
      refresh();
      return bytes;
    },
    getValue(ptr, type = "i8") {
      refresh();
      if (type.endsWith("*")) return view.getUint32(ptr, true);
      switch (type) {
        case "i1":
        case "i8":
          return view.getInt8(ptr);
        case "i16":
          return view.getInt16(ptr, true);
        case "i32":
          return view.getInt32(ptr, true);
        case "i64":
          return view.getBigInt64(ptr, true);
        case "float":
          return view.getFloat32(ptr, true);
        case "double":
          return view.getFloat64(ptr, true);
        default:
          throw new TypeError(`Unknown value type: ${type}`);
      }
    },
    setValue(ptr, value, type = "i8") {
      refresh();
      if (type.endsWith("*")) return view.setUint32(ptr, value, true);
      switch (type) {
        case "i1":
        case "i8":
          return view.setInt8(ptr, value);
        case "i16":
          return view.setInt16(ptr, value, true);
        case "i32":
          return view.setInt32(ptr, value, true);
        case "i64":
          return view.setBigInt64(ptr, BigInt(value), true);
        case "float":
          return view.setFloat32(ptr, value, true);
        case "double":
          return view.setFloat64(ptr, value, true);
        default:
          throw new TypeError(`Unknown value type: ${type}`);
      }
    },
  };
  // Raw consumers pass one pointer. The reader also supplies the record length
  // so malformed metadata is rejected before the pointer-based getters run.
  module._om_variable_init = (ptr, size = undefined) => {
    if (size !== undefined && instance.exports.om_variable_validate(ptr, BigInt(size)) !== 0) return 0;
    return instance.exports.om_variable_init(ptr);
  };
  for (const name of readerExports) module[`_${name}`] = instance.exports[name];
  options.onRuntimeInitialized?.call(module);
  return module;
}

const readerExports = [
  "om_header_size",
  "om_header_type",
  "om_trailer_size",
  "om_trailer_read",
  "om_variable_get_type",
  "om_variable_get_dimensions_count",
  "om_variable_get_dimensions",
  "om_variable_get_chunks",
  "om_variable_get_name",
  "om_variable_get_compression",
  "om_variable_get_scale_factor",
  "om_variable_get_add_offset",
  "om_variable_get_children_count",
  "om_variable_get_children",
  "om_variable_get_scalar",
  "om_decoder_init",
  "om_decoder_init_index_read",
  "om_decoder_init_data_read",
  "om_decoder_read_buffer_size",
  "om_decoder_next_index_read",
  "om_decoder_next_data_read",
  "om_decoder_decode_chunks",
];
