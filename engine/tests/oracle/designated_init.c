#include <stdio.h>

struct Point {
  int x;
  int y;
};

union Word {
  int i;
  double d;
};

struct Scene {
  char name[8];
  struct Point pts[3];
  union Word weight;
  int active;
};

static struct Scene global_scene = {
  .weight = {.d = 2.5},
  .pts = {[1] = {.y = 9}},
  .name = "top",
};

int main(void) {
  struct Scene local_scene = {
    .active = 1,
    .pts = {[2].x = 7, [0] = {1, 2}},
    .name = "ok",
    .weight = {.i = 42},
  };

  printf("global:%s:(%d,%d),(%d,%d):%.1f:%d\n",
         global_scene.name,
         global_scene.pts[0].x,
         global_scene.pts[0].y,
         global_scene.pts[1].x,
         global_scene.pts[1].y,
         global_scene.weight.d,
         global_scene.active);

  printf("local:%s:(%d,%d),(%d,%d),(%d,%d):%d:%d\n",
         local_scene.name,
         local_scene.pts[0].x,
         local_scene.pts[0].y,
         local_scene.pts[1].x,
         local_scene.pts[1].y,
         local_scene.pts[2].x,
         local_scene.pts[2].y,
         local_scene.weight.i,
         local_scene.active);
  return 0;
}
