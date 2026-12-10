// Ships in PetPlay-VRCOrigin.unitypackage. Explains the two ways the origin prefabs break:
// - Modular Avatar is missing (or the project has compile errors): the prefab's components show
//   as "missing script" and VRChat's build fails with "Error while saving Prefab ... missing
//   script". Warned once per editor session on load, and the avatar build stops early with the
//   fix spelled out instead.
// - PetPlayOriginV2 on a VRChat SDK without SenderLocalPosition (3.10.6 has it, 3.10.3-beta.2
//   does not), whose contact receivers cannot output
//   SenderLocalPosition: the rig would upload and silently report nothing.
// It also moves a project still in the pre-v0.0.70 layout (v1 at the top, v2 in V2/) to the
// current one (v2 at the top, v1 in Legacy-V1/), keeping asset GUIDs, so avatars keep working.
//
// Uses reflection only for the dependency probes, so it compiles with or without Modular Avatar.
// Canonical source: petplay/unity/PetPlayOrigin/SetupCheck/PetPlayOriginSetupCheck.cs
using System;
using System.Collections.Generic;
using System.Linq;
using UnityEditor;
using UnityEngine;
using VRC.SDKBase.Editor.BuildPipeline;

namespace PetPlay.Origin.Editor
{
    [InitializeOnLoad]
    public class PetPlayOriginSetupCheck : IVRCSDKPreprocessAvatarCallback
    {
        const string ModularAvatarUrl = "https://modular-avatar.nadena.dev/";
        const string DialogShownKey = "PetPlay.Origin.MissingModularAvatarDialogShown";

        const string MissingModularAvatar =
            "PetPlay Origin needs Modular Avatar, which this project does not have. Without it the " +
            "PetPlayOrigin prefab's components show as \"missing script\" and the avatar build fails.\n\n" +
            "Fix: in VCC or ALCOM add the Modular Avatar repository (\"Add to VCC\" on " +
            ModularAvatarUrl + "), then Manage Project > add Modular Avatar. Unity recompiles and the " +
            "prefab's components come back on their own.";

        static PetPlayOriginSetupCheck()
        {
            EditorApplication.delayCall += OnEditorLoaded;
        }

        // Before NDMF / Modular Avatar (-11000) and VRCFury, after VRCFury's start check.
        public int callbackOrder => -100000;

        public bool OnPreprocessAvatar(GameObject avatar)
        {
            var rigs = avatar.GetComponentsInChildren<Transform>(true)
                .Where(t => t.name.StartsWith("PetPlayOrigin", StringComparison.Ordinal))
                .ToList();
            if (rigs.Count == 0) return true;

            var broken = rigs.Where(t => t.GetComponents<Component>().Any(c => c == null)).ToList();
            if (broken.Count > 0)
            {
                string where = string.Join(", ", broken.Select(t => t.name));
                string why = HasModularAvatar()
                    ? "Modular Avatar is installed, so the scripts are missing because the project has " +
                      "compile errors. Fix the first red error in the Console, then build again."
                    : MissingModularAvatar;
                Debug.LogError($"[PetPlay Origin] Build stopped: {where} has missing scripts. {why}", broken[0]);
                return false;
            }

            if (!SupportsSenderLocalPosition() && rigs.Any(t => t.name.StartsWith("PetPlayOriginV2", StringComparison.Ordinal)))
            {
                Debug.LogError(
                    "[PetPlay Origin] Build stopped: PetPlayOriginV2 needs a newer VRChat Avatar SDK (3.10.6 or later): " +
                    "this one's contact receivers cannot output SenderLocalPosition. Update the SDK in VCC/ALCOM, or use " +
                    "Legacy-V1/PetPlayOrigin.prefab instead.");
                return false;
            }

            if (rigs.Any(t => t.name.StartsWith("PetPlayOriginV2", StringComparison.Ordinal)) &&
                rigs.Any(t => t.name == "PetPlayOrigin" || t.name.StartsWith("PetPlayOrigin ", StringComparison.Ordinal)))
            {
                Debug.LogWarning("[PetPlay Origin] This avatar has both PetPlayOriginV2 and the legacy v1 " +
                                 "PetPlayOrigin. PetPlay only reads v2; remove the v1 prefab.");
            }
            return true;
        }

        public static void OnEditorLoaded()
        {
            MigrateLayout();
            if (HasModularAvatar()) return;
            Debug.LogError("[PetPlay Origin] " + MissingModularAvatar);
            if (Application.isBatchMode || SessionState.GetBool(DialogShownKey, false)) return;
            SessionState.SetBool(DialogShownKey, true);
            if (EditorUtility.DisplayDialog("PetPlay Origin: Modular Avatar missing", MissingModularAvatar,
                    "Open Modular Avatar site", "Close"))
            {
                Application.OpenURL(ModularAvatarUrl);
            }
        }

        const string Origin = "Assets/PetPlay/Origin";

        /// Where each shipped asset belongs, by GUID. v1 entries come first: v2 moves into the paths
        /// they free up.
        static readonly (string guid, string path)[] Layout =
        {
            ("9d18f8347ed11e3b49a409c042d50ed7", Origin + "/Legacy-V1/Animations"),
            ("e16dd09be4788e63a80de465762c8fea", Origin + "/Legacy-V1/PetPlayOrigin.prefab"),
            ("8b75a4c2169afc79b96c2ef05d195e98", Origin + "/Legacy-V1/World.prefab"),
            ("efd100ca212de7abdb0d3ca094cfc324", Origin + "/Legacy-V1/README.txt"),
            ("20df274301d6a7dabaa1d42f6b085b9a", Origin + "/Animations"),
            ("9613ee4b8b65ac7e2954499ac2a012ed", Origin + "/PetPlayOriginV2.prefab"),
            ("069711b291793c55abd7e39aff02191f", Origin + "/World.prefab"),
            ("b379f434805008895b395913c8f10b88", Origin + "/README.txt"),
        };

        /// Packages before v0.0.70 put v1 at Origin/ and v2 in Origin/V2/. Importing a newer package
        /// over that keeps the old paths, because Unity places assets it already has by GUID. Moves
        /// them to the current layout (v2 at Origin/, v1 in Origin/Legacy-V1/) with
        /// AssetDatabase.MoveAsset, which keeps GUIDs and so every avatar reference. Assets the user
        /// moved elsewhere (outside Assets/PetPlay/Origin) are left alone. No-op on the current layout.
        public static void MigrateLayout()
        {
            var moved = new List<string>();
            foreach (var (guid, target) in Layout)
            {
                string current = AssetDatabase.GUIDToAssetPath(guid);
                if (string.IsNullOrEmpty(current) || current == target) continue;
                // GUIDToAssetPath can still name a deleted asset.
                if (string.IsNullOrEmpty(AssetDatabase.AssetPathToGUID(current, AssetPathToGUIDOptions.OnlyExistingAssets))) continue;
                if (!current.StartsWith(Origin + "/", StringComparison.Ordinal)) continue;
                if (!string.IsNullOrEmpty(AssetDatabase.AssetPathToGUID(target, AssetPathToGUIDOptions.OnlyExistingAssets)))
                {
                    Debug.LogWarning($"[PetPlay Origin] Not moving {current}: {target} is taken.");
                    continue;
                }
                string parent = target.Substring(0, target.LastIndexOf('/'));
                if (!AssetDatabase.IsValidFolder(parent)) AssetDatabase.CreateFolder(Origin, parent.Substring(Origin.Length + 1));
                string error = AssetDatabase.MoveAsset(current, target);
                if (!string.IsNullOrEmpty(error)) Debug.LogWarning($"[PetPlay Origin] Moving {current} to {target}: {error}");
                else moved.Add(current + " -> " + target);
            }
            const string v2 = Origin + "/V2";
            if (AssetDatabase.IsValidFolder(v2) && AssetDatabase.FindAssets("", new[] { v2 }).Length == 0)
            {
                AssetDatabase.DeleteAsset(v2);
            }
            if (moved.Count > 0)
            {
                Debug.Log("[PetPlay Origin] Updated the folder layout: v2 is now " + Origin +
                          "/PetPlayOriginV2.prefab, legacy v1 is in Legacy-V1/. Avatars keep their " +
                          "references. Moved: " + string.Join("; ", moved));
            }
        }

        static bool HasModularAvatar() =>
            FindType("nadena.dev.modular_avatar.core.ModularAvatarParameters") != null;

        static bool SupportsSenderLocalPosition()
        {
            var advanced = FindType("VRC.Dynamics.ContactReceiver+AdvancedParameter");
            return advanced != null && advanced.IsEnum && Enum.GetNames(advanced).Contains("SenderLocalPosition");
        }

        static Type FindType(string fullName) =>
            AppDomain.CurrentDomain.GetAssemblies()
                .Select(a => a.GetType(fullName, false))
                .FirstOrDefault(t => t != null);
    }
}
