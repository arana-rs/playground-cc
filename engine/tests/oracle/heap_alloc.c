#include <stdio.h>
#include <stdlib.h>

struct Item {
  int id;
  double score;
};

int main(void) {
  free(NULL);

  int *zeros = calloc(4, sizeof(int));
  if (zeros == NULL) return 1;
  printf("zeros=%d,%d,%d,%d\n", zeros[0], zeros[1], zeros[2], zeros[3]);

  for (int i = 0; i < 4; i++) zeros[i] = (i + 1) * 11;
  int *grown = realloc(zeros, 6 * sizeof(int));
  if (grown == NULL) {
    free(zeros);
    return 1;
  }
  grown[4] = 55;
  grown[5] = 66;
  printf("grown=%d,%d,%d,%d,%d,%d\n",
         grown[0],
         grown[1],
         grown[2],
         grown[3],
         grown[4],
         grown[5]);

  int *shrunk = realloc(grown, 2 * sizeof(int));
  if (shrunk == NULL) {
    free(grown);
    return 1;
  }
  printf("shrunk=%d,%d\n", shrunk[0], shrunk[1]);
  void *freed = realloc(shrunk, 0);
  if (freed != NULL) free(freed);

  struct Item *arr = realloc(NULL, 2 * sizeof(*arr));
  if (arr == NULL) return 1;
  struct Item first = {.id = 1, .score = 2.5};
  arr[0] = first;
  arr[1].id = 2;
  arr[1].score = 7.5;
  printf("items=%d:%.1f,%d:%.1f\n", arr[0].id, arr[0].score, arr[1].id, arr[1].score);
  free(arr);
  return 0;
}
