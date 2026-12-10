PetPlay VRC Origin v1 (legacy)
==============================

Use PetPlayOriginV2.prefab from this package instead, unless your project's VRChat
Avatar SDK is older than 3.10.6. Put only one of the two on an avatar.

Install:
  1. Needs Modular Avatar (https://modular-avatar.nadena.dev, add it with VCC/ALCOM).
     Without it the prefab shows "missing script" components and the build fails.
  2. Drag PetPlayOrigin.prefab directly onto your Avatar root (the GameObject
     with VRCAvatarDescriptor) at local position (0,0,0), rotation (0,0,0), scale (1,1,1).
  3. Build and upload your avatar as usual.

Details:
  - 0 synced Expression Parameter bits (all parameters are local-only OSC floats).
  - Always-on locally when wearing the avatar; disabled for remote players.
  - Range: +-512 m per axis, continuous 360 deg yaw.
  - Emits /avatar/parameters/PetPlay/Origin/{Pos{X,Y,Z}{Pos,Neg},YawMag_Angle,YawSign_Angle}.
