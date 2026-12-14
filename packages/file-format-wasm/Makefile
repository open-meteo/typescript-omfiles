# Define the compiler and flags
EMCC = emcc

EXPORTED_FUNCS = '[\
	"_om_header_size",\
	"_om_header_type",\
	"_om_trailer_size",\
	"_om_trailer_read",\
	"_om_variable_init",\
	"_om_variable_validate",\
	"_om_variable_get_type",\
	"_om_variable_get_dimensions_count",\
	"_om_variable_get_dimensions",\
	"_om_variable_get_chunks",\
	"_om_variable_get_name",\
	"_om_variable_get_compression",\
	"_om_variable_get_scale_factor",\
	"_om_variable_get_add_offset",\
	"_om_variable_get_children_count",\
	"_om_variable_get_children",\
	"_om_variable_get_scalar",\
	"_om_decoder_init",\
	"_om_decoder_size",\
	"_om_decoder_init_index_read",\
	"_om_decoder_init_data_read",\
	"_om_decoder_read_buffer_size",\
	"_om_decoder_next_index_read",\
	"_om_decoder_next_data_read",\
	"_om_decoder_decode_chunks",\
	"_malloc",\
	"_free"\
]'

RUNTIME_METHODS = '[\
	"setValue",\
	"getValue",\
	"HEAPU8"\
]'

# Rust is built by scripts/build-wasm.sh on the host. Docker only links the
# archive and creates the existing Emscripten Node/browser module factories.
RUST_LIB ?= /rustlib/libom_file_format_core.a
ASSERTIONS ?= 0
CFLAGS = -O3 -msimd128 --no-entry \
         -sASSERTIONS=$(ASSERTIONS) -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16MB \
         -sSTACK_SIZE=5MB -sWASM_BIGINT=1 -sFILESYSTEM=0 \
         -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=OmFileFormat \
         -sEXPORTED_FUNCTIONS=$(EXPORTED_FUNCS) \
         -sEXPORTED_RUNTIME_METHODS=$(RUNTIME_METHODS)

.PHONY: all web node
all: web node
web: dist/om_file_format.web.js
node: dist/om_file_format.node.js

dist/om_file_format.web.js: $(RUST_LIB) Makefile
	mkdir -p dist
	$(EMCC) $(RUST_LIB) $(CFLAGS) -sENVIRONMENT=web -o $@

dist/om_file_format.node.js: $(RUST_LIB) Makefile
	mkdir -p dist
	$(EMCC) $(RUST_LIB) $(CFLAGS) -sENVIRONMENT=node -o $@
