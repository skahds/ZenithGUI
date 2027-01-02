# Scope these Windows workarounds to the whisper-rs-sys build copy.
if(NOT PROJECT_NAME STREQUAL "whisper.cpp" OR NOT GGML_VULKAN)
    return()
endif()

# Shorten the nested shader compiler path for MSVC's MAX_PATH limit.
set_property(DIRECTORY PROPERTY EP_BASE "${CMAKE_BINARY_DIR}/vk")

# whisper.cpp 1.8.3 emits duplicate RoundingModeRTE instructions with newer glslc.
get_filename_component(parent "${CMAKE_SOURCE_DIR}" DIRECTORY)
get_filename_component(build_parent "${CMAKE_BINARY_DIR}" DIRECTORY)
set(rte "${CMAKE_SOURCE_DIR}/ggml/src/ggml-vulkan/vulkan-shaders/rte.glsl")
if(parent STREQUAL build_parent AND EXISTS "${rte}")
    file(READ "${rte}" source)
    if(NOT source MATCHES "WHISPER_RTE_INCLUDED")
        file(WRITE "${rte}" "#ifndef WHISPER_RTE_INCLUDED\n#define WHISPER_RTE_INCLUDED\n${source}\n#endif\n")
    endif()
endif()
