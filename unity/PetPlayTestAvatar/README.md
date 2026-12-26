# PetPlay test avatar

A public VRChat avatar for trying PetPlay's world position without putting the GPS on your own
avatar: the VRChat SDK's Robot sample plus `../PetPlayOrigin/PetPlayOriginV2.prefab`.

In VRChat: [PetPlay Test Avatar](https://vrchat.com/home/avatar/avtr_4961d709-0521-49e8-9760-1b14e4b00920) (PC only).

The Robot sample is under the VRChat Distro license (`License.txt` in its folder), which allows
sharing it, modified or not, free of charge. Keep bought or licensed assets out of this avatar.

## Building

The Unity project is separate from this repository. It needs Unity 2022.3.22f1, the VRChat Avatar SDK
3.10.6+, Modular Avatar, the GPS assets in `Assets/PetPlay/Origin/` (this repository's
`unity/PetPlayOrigin/` without `Builders/` and `Legacy-V1/`), and agentic-unity's avatar helpers.

```sh
unity_worker.py PROJECT run PetPlayTestAvatarBuilder.cs --call PetPlayTestAvatarBuilder.Build -- -dir OUT
```

`Build` writes `Assets/PetPlayTestAvatar/PetPlayTestAvatar.unity`, keeping the upload slot of an earlier
build, checks an SDK-preprocessed copy and renders it to `OUT/preview.png`. After that,
`unity_worker.py PROJECT upload Assets/PetPlayTestAvatar/PetPlayTestAvatar.unity` updates the avatar.
`Publish` in the same file makes the uploaded avatar public.
