struct S {
  const int x;
  int y;
};
int main(void) {
  struct S s = {1, 2};
  s.x = 3;
  return 0;
}
