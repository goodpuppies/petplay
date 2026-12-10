PetPlay VRC Origin (Modular Avatar Prefab)
==========================================

Install:
  1. Needs VRChat Avatar SDK 3.10.6+ and Modular Avatar
     (https://modular-avatar.nadena.dev, add it with VCC/ALCOM). Without Modular
     Avatar the prefab shows "missing script" components and the build fails.
  2. Drag PetPlayOriginV2.prefab onto your Avatar root (the GameObject with
     VRCAvatarDescriptor) at local position (0,0,0), rotation (0,0,0), scale (1,1,1).
     Legacy-V1/ holds the older v1 rig for SDKs before 3.10.6; never use both.
  3. Build and upload your avatar as usual.

Details:
  - 0 synced Expression Parameter bits (all parameters are local-only OSC floats).
  - Always-on locally when wearing the avatar; disabled for remote players.
  - Range: 8192 m from world origin (fine scale to 768 m), continuous 360 deg yaw.
  - Emits /avatar/parameters/PetPlay/OriginV2/{Pos,Fwd,CoarsePos,CoarseFwd}[_SenderLocalPosition{X,Y,Z}].
  - Safe with VRCFury, AAO and d4rk Avatar Optimizer.
