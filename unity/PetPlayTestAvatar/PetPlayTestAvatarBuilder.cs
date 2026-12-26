// Builds the public PetPlay test avatar: the VRChat SDK's Robot sample plus the PetPlay GPS
// (PetPlayOriginV2.prefab). The Robot is under VRChat's Distro license, which allows sharing it,
// modified or not, free of charge. See README.md here for the project and the upload.
//
// Build() writes the scene (keeping its upload slot when it exists), then checks an SDK-preprocessed
// copy and renders it to <-dir>/preview.png. Publish() makes the uploaded avatar public.
// Both run in the warm worker: unity_worker.py PROJECT run <this file> --call PetPlayTestAvatarBuilder.Build -- -dir DIR
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using nadena.dev.modular_avatar.core;
using UnityEditor;
using UnityEditor.Animations;
using UnityEditor.SceneManagement;
using UnityEngine;
using VRC.Core;
using VRC.Dynamics;
using VRC.SDK3.Avatars.Components;
using VRC.SDK3.Avatars.ScriptableObjects;
using VRC.SDK3.Dynamics.Contact.Components;
using VRC.SDKBase.Editor.Api;
using VRC.SDKBase.Editor.BuildPipeline;
using VRC.SDKBase.Validation.Performance;
using VRC.SDKBase.Validation.Performance.Stats;

public static class PetPlayTestAvatarBuilder
{
    const string Sample = "Packages/com.vrchat.avatars/Samples/Dynamics/Robot Avatar/Avatar Dynamics Robot Avatar PC.unity";
    const string Gps = "Assets/PetPlay/Origin/PetPlayOriginV2.prefab";
    const string Target = "Assets/PetPlayTestAvatar/PetPlayTestAvatar.unity";
    const string Title = "PetPlay Test Avatar";
    const string Description = "Robot with the PetPlay GPS: tells PetPlay on your own PC where you are in the world, over OSC.";

    static void Log(string s) => Debug.Log("[PetPlayTestAvatar] " + s);
    static void Require(bool ok, string what) { if (!ok) throw new Exception(what); }
    static VRCAvatarDescriptor Avatar(UnityEngine.SceneManagement.Scene s) =>
        s.GetRootGameObjects().SelectMany(g => g.GetComponentsInChildren<VRCAvatarDescriptor>(true)).Single();

    public static void Build()
    {
        GameObject copy = null;
        try
        {
            string slot = "";
            if (File.Exists(Target))
                slot = Avatar(EditorSceneManager.OpenScene(Target, OpenSceneMode.Single)).GetComponent<PipelineManager>().blueprintId;

            Directory.CreateDirectory(Path.GetDirectoryName(Target));
            var scene = EditorSceneManager.OpenScene(Sample, OpenSceneMode.Single);
            Require(EditorSceneManager.SaveScene(scene, Target, true), "could not copy the sample scene");
            scene = EditorSceneManager.OpenScene(Target, OpenSceneMode.Single);
            var avatar = Avatar(scene).gameObject;
            avatar.name = "PetPlay Test Avatar";
            avatar.GetComponent<PipelineManager>().blueprintId = slot;
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(Gps);
            Require(prefab, "no GPS prefab at " + Gps);
            var gps = (GameObject)PrefabUtility.InstantiatePrefab(prefab, avatar.transform);
            gps.transform.localPosition = Vector3.zero;
            gps.transform.localRotation = Quaternion.identity;
            gps.transform.localScale = Vector3.one;
            Require(EditorSceneManager.SaveScene(scene), "could not save " + Target);

            copy = UnityEngine.Object.Instantiate(avatar);
            copy.name = avatar.name;
            Require(VRCBuildPipelineCallbacks.OnPreprocessAvatar(copy), "SDK preprocessing failed");
            Check(copy, prefab);
            Preview(copy, AgentJob.Arg("-dir"));
            Log("PASS " + Target + (slot == "" ? " (no upload slot yet)" : " (slot kept)"));
            AgentJob.Exit(0);
        }
        catch (Exception e) { Debug.LogException(e); Log("FAILED: " + e.Message); AgentJob.Exit(1); }
        finally { if (copy) UnityEngine.Object.DestroyImmediate(copy); }
    }

    static void Check(GameObject copy, GameObject prefab)
    {
        Require(copy.GetComponentsInChildren<Transform>(true).Sum(t => GameObjectUtility.GetMonoBehavioursWithMissingScriptCount(t.gameObject)) == 0, "missing scripts");
        foreach (var r in copy.GetComponentsInChildren<Renderer>(true))
            Require(r is ParticleSystemRenderer || r.sharedMaterials.All(m => m && m.shader && m.shader.name != "Hidden/InternalErrorShader"), "missing material on " + r.name);

        var outputs = prefab.GetComponent<ModularAvatarParameters>().parameters.Select(p => p.nameOrPrefix).ToArray();
        var d = copy.GetComponent<VRCAvatarDescriptor>();
        var listed = d.expressionParameters.parameters;
        var fx = d.baseAnimationLayers.Where(l => l.type == VRCAvatarDescriptor.AnimLayerType.FX).Select(l => l.animatorController).OfType<AnimatorController>().Single();
        foreach (string o in outputs)
        {
            Require(listed.Any(p => p.name == o && !p.networkSynced && !p.saved && p.valueType == VRCExpressionParameters.ValueType.Float), "not a local expression parameter: " + o);
            Require(fx.parameters.Any(p => p.name == o), "not in the FX controller: " + o);
        }
        int wanted = prefab.GetComponentsInChildren<VRCContactReceiver>(true).Length;
        var receivers = copy.GetComponentsInChildren<VRCContactReceiver>(true).Where(r => outputs.Contains(r.parameter)).ToArray();
        Require(wanted > 0 && receivers.Length == wanted, $"{receivers.Length} GPS receivers, expected {wanted}");
        Require(receivers.All(r => r.localOnly && r.allowSelf && !r.allowOthers && (r.advancedParameters & ContactReceiver.AdvancedParameter.SenderLocalPosition) != 0), "a GPS receiver changed");

        var stats = new AvatarPerformanceStats(false);
        AvatarPerformance.CalculatePerformanceStats(copy.name, copy, stats, false);
        Log($"{outputs.Length} GPS floats, {receivers.Length} receivers, {d.expressionParameters.CalcTotalCost()} synced bits, rank {stats.GetPerformanceRatingForCategory(AvatarPerformanceCategory.Overall)}");
        foreach (AvatarPerformanceCategory c in Enum.GetValues(typeof(AvatarPerformanceCategory)))
            if (c != AvatarPerformanceCategory.None && c != AvatarPerformanceCategory.AvatarPerformanceCategoryCount && c != AvatarPerformanceCategory.Overall && stats.GetPerformanceRatingForCategory(c) > PerformanceRating.Good)
                Log($"  {c}: {stats.GetPerformanceRatingForCategory(c)}");
    }

    static void Preview(GameObject avatar, string dir)
    {
        if (string.IsNullOrEmpty(dir)) return;
        Directory.CreateDirectory(dir);
        var u = new PreviewRenderUtility();
        try
        {
            u.AddSingleGO(UnityEngine.Object.Instantiate(avatar, Vector3.zero, Quaternion.identity));
            u.camera.fieldOfView = 30; u.camera.nearClipPlane = 0.01f; u.camera.farClipPlane = 50;
            u.camera.transform.position = new Vector3(.8f, 1.2f, 4.4f);
            u.camera.transform.LookAt(new Vector3(0, 1f, 0));
            u.camera.clearFlags = CameraClearFlags.SolidColor; u.camera.backgroundColor = new Color(.37f, .41f, .49f);
            u.lights[0].intensity = 1.1f; u.lights[0].transform.rotation = Quaternion.Euler(30, -150, 0); u.lights[1].intensity = .7f;
            u.ambientColor = new Color(.5f, .5f, .5f);
            u.BeginStaticPreview(new Rect(0, 0, 800, 800));
            u.Render(true);
            File.WriteAllBytes(dir + "/preview.png", u.EndStaticPreview().EncodeToPNG());
        }
        finally { u.Cleanup(); }
    }

    /// Makes the slot named in the scene public, once its upload is complete.
    public static async void Publish()
    {
        AgentJob.Hold();
        try
        {
            string id = Avatar(EditorSceneManager.OpenScene(Target, OpenSceneMode.Single)).GetComponent<PipelineManager>().blueprintId;
            Require(!string.IsNullOrEmpty(id), "the scene has no upload slot");
            var data = await VRCApi.GetAvatar(id, true);
            Require(data.Name == Title && !data.PendingUpload && !string.IsNullOrEmpty(data.GetLatestAssetUrlForPlatform("standalonewindows")), "the slot is not this avatar, or not uploaded");
            data.ReleaseStatus = "public";
            data.Description = Description;
            await VRCApi.UpdateAvatarInfo(id, data);
            data = await VRCApi.GetAvatar(id, true);
            Require(data.ReleaseStatus == "public", "VRChat still says " + data.ReleaseStatus);
            Log($"{data.Name} is {data.ReleaseStatus}, v{data.Version}: https://vrchat.com/home/avatar/{id}");
            AgentJob.Exit(0);
        }
        catch (Exception e) { Debug.LogException(e); Log("FAILED: " + e.Message); AgentJob.Exit(1); }
    }
}
