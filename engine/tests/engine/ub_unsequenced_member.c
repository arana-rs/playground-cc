struct Pair {
  int x;
  int y;
};

int main(void) {
  struct Pair p = {1, 2};
  p.x = p.x++;
  return 0;
}
