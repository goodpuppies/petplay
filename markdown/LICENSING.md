# PetPlay licensing

The [MIT license](../LICENSE) covers original PetPlay code and documentation in this
repository. Keep the copyright and permission notice with copies or substantial portions.
The collective credit reflects contributions since 2024. Confirm permission for earlier
contributions made before the license was added. Existing upstream notices still apply.

## Submodules reviewed on 2026-12-18

Paths below are relative to [submodules](../submodules). Revisions identify
the submodule commits reviewed for this update. The first ten projects and stageforge
now have MIT license files for original contributions. Third-party files retain their
own terms. For example, the OpenVR bindings include Valve binaries and headers and
a separately credited rawdraw header in CTest.

| Repository | Revision | Evidence |
| --- | --- | --- |
| GOLXROG | f7a654b | MIT |
| OpenVR_TS_Bindings_Deno | 2563c05 | MIT, separate from Valve's SDK |
| irohworker | 3e77469 | MIT |
| petplay_mediatransport | 11143e5 | MIT. Preserve all three notices in vendor/moq-vaapi for ChromiumOS and libva code |
| petplay_ovrdriver | 9346462 | MIT. Vendored OpenVR has BSD-3-Clause terms and Vulkan includes Apache-2.0 |
| petplayserver | d27f75b | MIT |
| raylib_ts_bindings_deno | afa1941 | MIT, separate from raylib |
| raythree | e743080 | MIT |
| screen-streamer | b902e87 | MIT. Vendored scap is MIT |
| threewebxrwebgpudeno | 3bb828e | MIT. Check vendor/three-msdf-text-utils and its Roboto atlas separately |
| byte_type_C | 56cdc7b | MIT in LICENSE |
| gluten | 8827026 | Apache-2.0 in LICENSE |
| stageforge | 105e653 | MIT in deno.json and LICENSE |
| gluten/OpenGL-Registry | 5bae873 | Uninitialized. Check file-level terms if used |
| threewebxrwebgpudeno/submodules/iwer | bc8da89 | MIT in LICENSE |
| threewebxrwebgpudeno/submodules/uikit | 702be7d | MIT in LICENSE. packages/msdfonts/LICENSE also lists Apache-2.0 and OFL-1.1 fonts |
| threewebxrwebgpudeno/submodules/xr | 95e9568 | MIT in LICENSE |

## Package review

The [CSV inventory](dependency-licenses.csv) groups external packages by ecosystem,
name and version. It covers 777 Cargo, 257 npm and 21 JSR entries from the root and
direct submodule Deno lockfiles, native/pathfinderText, screen-streamer and both media
transport Cargo lockfiles. Peer variants are merged. JSR packages distributed through
npm can appear in both ecosystems. Evidence comes from package manifests, registry
metadata, license files and source headers. File-based pattern matches are marked in
the CSV. This snapshot includes optional, development and platform-specific packages.

- The default Linux media helper's Cargo tree includes attohttpc 0.30.1 via
  moq-tokio, web-transport-iroh, iroh, portmapper and igd-next. For external builds
  containing it, give recipients the [source link](../resources/licenses/attohttpc.txt)
  and [MPL-2.0 text](../resources/licenses/MPL-2.0.txt). Update the link if the version
  changes and provide any changes to covered files. The [Mozilla FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)
  explains how this works in a larger program. Check dwrote 0.10.0 under the same
  terms if distributing the Windows font-kit backend.
- For servo-freetype-sys 4.0.5 review the FreeType License option and its credit
  requirements if bundling FreeType. The package lists FTL / GPL-2.0. Both locked
  r-efi versions offer MIT or Apache-2.0 alongside LGPL-2.1-or-later.
- Font Awesome Free 6.6.0 has [separate terms](../resources/licenses/fontawesome.txt)
  for icons (CC BY 4.0), code (MIT) and fonts (OFL 1.1). Credit Fonticons, Inc.,
  link the license and identify changes when distributing icons.
- Preserve applicable upstream copyright, license and NOTICE files, including
  Unicode data notices. The CSV alone cannot serve as a release notice bundle.

## Remaining release checks

The [build](../utils/build.ts) embeds resources. Make notices accessible alongside
downloads and check the actual binaries for each target. Embedded files alone may be
hard for recipients to read.

- [Resource notices](../resources/licenses) cover raylib, scap, OpenVR, Font Awesome
  and attohttpc. Verify the origin and version of openvr_api.dll against the Valve
  notice, and establish redistribution rights for denotauri.exe and fumo.funky.
- [Roboto](../resources/fonts/roboto/README.md) has Apache-2.0 documentation.
  Verify the provenance of the Material Icons font, modified atlas, GLB fonts and
  artwork. Keep the Glyph, Pathfinder, Rune and Windfoil notices in
  [pathfinderText](../native/pathfinderText) and the [LightVolumes notice](../unity/PetPlayDepth/LightVolumes-LICENSE.md).
- The CSV excludes URL imports, nested pnpm development workspaces, local path
  packages, research and issue probes, runtime downloads and system libraries.
  The root lock includes 123 remote URLs spanning Three.js, byte_type_C, Deno std,
  Win32 bindings, GLFW binaries and deno.land/x modules. Check the exact files
  and bundled native libraries before claiming complete release coverage.
