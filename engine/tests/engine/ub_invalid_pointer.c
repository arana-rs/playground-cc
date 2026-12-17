int main(void) {
  int x = 1;
  int *p = &x;
  unsigned char *b = (unsigned char *)&p;
  b[0] = 0;
  return *p;
}
