#include <stdint.h>
#include <pthread.h>
typedef struct { float x, y, z, w; } Vec4;
typedef int32_t (*callback)(int32_t);
int32_t add(int32_t a, int32_t b) { return a + b; }
double sum_struct(Vec4 v) { return v.x + v.y + v.z + v.w; }
Vec4 scale_struct(Vec4 v, float s) { return (Vec4){v.x * s, v.y * s, v.z * s, v.w * s}; }
int32_t call_back(callback cb, int32_t v) { return cb(v) + 1; }
